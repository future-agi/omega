import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { maskKnownCredentialValues } from "@omega/core";
import { StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerOptions } from "../agent-server.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { resetBuckets } from "./channel-cue.js";
import { ChannelInbox } from "./channel-inbox.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  resetBuckets(); // the per-chat message bucket is shared process-wide; each fixture starts with a full one
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});
const secret = () => randomBytes(32).toString("hex");
const botCredential = () => `123456789:${secret()}`;
// The typing indicator has its own tests below; every other test keeps the Bot API traffic to the replies.
const config = () => ({ indicators: false, deploymentId: "fixture-deployment", entryId: "greet", allowedChats: ["-1001", "555"],
  botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" } });
const update = (id = 1, extra: Record<string, unknown> = {}) => ({ update_id: id,
  message: { message_id: id + 100, from: { id: 7 }, chat: { id: -1001, type: "supergroup" }, text: "Ada", ...extra } });
const header = "x-telegram-bot-api-secret-token";
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
type Config = ReturnType<typeof config>;
type Channel = Config & { readonly allowedUsers?: readonly string[] };
type Factory = (config: Channel, options: { env: NodeJS.ProcessEnv; upstream: { host: string; port: number; token: string };
  auth: ServeAuthHandlers; draining: () => boolean; stopped?: () => boolean; fetch: typeof fetch; inbox: ChannelInbox }) => Mount;
async function factory(): Promise<Factory> {
  // A missing implementation fails each named contract test, not import collection during RED.
  const modulePath = "./channels-telegram.ts";
  const module = await import(modulePath).catch(() => undefined);
  expect(module?.createTelegramChannelMount, "Telegram channel mount must be implemented").toBeTypeOf("function");
  return module!.createTelegramChannelMount;
}
async function scratch() {
  const root = fileURLToPath(new URL("../../../../../.omega/task-2731/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "fixture-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Thread = { id: string; entryId: string; metadata: Record<string, unknown> };
type Run = { id: string; entryId: string; threadId: string; status: string; output: unknown };
async function serve(auth: ServeAuthHandlers = {}, channel: Partial<Channel> = {}, durable = false) {
  const createMount = await factory();
  const token = secret(), upstreamToken = secret(), botToken = botCredential(), secretToken = secret();
  const seen: Array<{ method: string; path: string; authorization?: string; body: Record<string, unknown>; stamp?: string | string[]; scope?: string | string[]; runBody?: string | string[] }> = [];
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const threads: Thread[] = [], runs: Run[] = [], held: Array<() => void> = [];
  const state = { draining: false, stopped: false, hold: false, failSend: false, throwSend: false, output: "Hello, Ada", mismatch: false, status: "succeeded",
    script: [] as Array<() => Response>, typingFail: false, holdTyping: false, typingHeld: [] as Array<() => void>, createFailures: 0 };
  const boundAuth = bindThreadResourceAuth(auth, { records: { threads: {
    get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id)
  } } } as unknown as StudioDevStore)!;
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ method, path: req.url ?? "/", authorization: req.headers.authorization, body,
        stamp: req.headers["x-omega-thread-stamp"], scope: req.headers["x-omega-thread-scope"], runBody: req.headers["x-omega-run-body-limit"] });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}");
        const matches = threads.filter(thread => thread.entryId === url.searchParams.get("entry") && thread.metadata.channelKey === metadata.channelKey);
        return reply({ threads: matches, total: matches.length, nextOffset: null });
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        if (state.createFailures > 0) { state.createFailures -= 1; return reply({ error: { code: "unavailable", message: "Fixture Studio unavailable" } }, 503); }
        const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata };
        threads.push(thread); return reply(thread, 201);
      }
      const getThread = /^\/studio\/v1\/threads\/([^/]+)$/.exec(url.pathname);
      if (getThread && method === "GET") {
        const thread = threads.find(candidate => candidate.id === getThread[1]);
        return reply(thread ?? { error: { code: "not_found", message: "Fixture thread not found" } }, thread ? 200 : 404);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId,
          threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const answer = () => reply({ ...run, status: state.status, output: state.output, ...(state.mismatch ? { threadId: "foreign" } : {}) });
        if (state.hold) held.push(answer); else answer(); return;
      }
      // No approval is pending or resolved for these runs.
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") return reply({ interrupts: [], pending: 0, lastEventId: null });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const store = durable ? await StudioDevStore.open({ location: path.join(await scratch(), "inbox.sqlite") }) : undefined;
  if (store) cleanups.push(async () => { store.close(); });
  const installation: Channel = { ...config(), ...channel };
  const transport: typeof fetch = async (url, init) => {
    posts.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    // Typing calls have their own answers; the reply scripts and failures apply to sendMessage only.
    if (String(url).endsWith("/sendChatAction")) {
      if (state.holdTyping) return new Promise<Response>(resolve => { state.typingHeld.push(() => resolve(Response.json({ ok: true, result: true }))); });
      return Response.json(state.typingFail ? { ok: false, description: `echo:${botToken}` } : { ok: true, result: true });
    }
    if (state.throwSend) throw new Error(`transport:${botToken}:${secretToken}`);
    const scripted = state.script.shift(); if (scripted) return scripted();
    return Response.json(state.failSend ? { ok: false, description: `echo:${botToken}:${secretToken}` }
      : { ok: true, result: { message_id: 900 } });
  };
  const make = () => createMount(installation, { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => state.draining, stopped: () => state.stopped,
    fetch: transport, inbox: new ChannelInbox(store ? { store } : {}) });
  let mount = make();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => state.draining, auth: boundAuth,
    mounts: [{ name: "telegram-fixture", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const url = `http://127.0.0.1:${front.port}`;
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await front.close(100); await mount.close(100); });
  const post = (value: unknown = update(), headers: Record<string, string> = { [header]: secretToken }, route = "/channels/telegram/greet") =>
    fetch(url + route, { method: "POST", headers, body: typeof value === "string" ? value : JSON.stringify(value) });
  return { url, token, botToken, secretToken, upstreamToken, seen, posts, threads, runs, state, post, release,
    settle: () => mount.settled(), close: () => mount.close(0),
    // A restart can change the bot's configuration, as an operator edit between two server runs does.
    restart: async (next: Partial<Channel> = {}) => { await mount.close(0); Object.assign(installation, next); mount = make(); } };
}

describe("deployed Telegram channel", () => {
  it("rejects missing and wrong secrets before JSON parsing even with a deployment bearer", async () => {
    const f = await serve();
    for (const headers of [{}, { [header]: "wrong" }, { [header]: "x".repeat(64) }]) {
      const response = await f.post("{invalid JSON", { ...headers, authorization: `Bearer ${f.token}` });
      expect(response.status).toBe(401); expect(await response.text()).not.toContain(f.secretToken);
    }
    expect((await f.post("{invalid JSON")).status).toBe(400);
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]);
  });
  it("admits only configured chats including private chats; an empty list denies all", async () => {
    const f = await serve();
    expect((await f.post(update(1, { chat: { id: -999, type: "supergroup" } }))).status).toBe(403);
    expect((await f.post(update(2, { chat: { id: 555, type: "private" } }))).status).toBe(200);
    await f.settle(); expect(f.runs).toHaveLength(1); expect(f.posts[0]?.body.chat_id).toBe("555");
    const denied = await serve({}, { allowedChats: [] }); expect((await denied.post()).status).toBe(403);
    await denied.settle(); expect(denied.seen).toEqual([]);
  });
  it("allowedUsers refuses a group message from an unlisted sender with 403 and starts no run", async () => {
    const f = await serve({}, { allowedUsers: ["8"] });
    const response = await f.post(update(1));
    expect(response.status).toBe(403); expect(await response.json()).toEqual({ error: "Channel not permitted" });
    await f.settle(); expect(f.seen).toEqual([]); expect(f.runs).toEqual([]); expect(f.posts).toEqual([]);
  });
  it("allowedUsers admits a listed sender in an allowed group and refuses a post with no sender", async () => {
    const f = await serve({}, { allowedUsers: ["7", "8"] });
    expect((await f.post(update(1))).status).toBe(200);
    expect((await f.post(update(2, { from: { id: 8 } }))).status).toBe(200);
    await f.settle(); expect(f.runs).toHaveLength(2); expect(f.posts).toHaveLength(2);
    // A channel post carries no `from`; the chat id the gateway falls back to is never a listed user.
    expect((await f.post(update(3, { from: undefined, chat: { id: -1001, type: "channel" } }))).status).toBe(403);
    await f.settle(); expect(f.runs).toHaveLength(2); expect(f.posts).toHaveLength(2);
  });
  it("a recovered admission from an unlisted sender is not run", async () => {
    const f = await serve({}, {}, true); f.state.hold = true;
    expect((await f.post(update(1))).status).toBe(200);
    // The join request is sent only after the run id is recorded, so the admission is mid-run when the server stops.
    await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/join"))).toBe(true));
    const calls = f.seen.length; f.state.hold = false;
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await f.restart({ allowedUsers: ["8"] }); await f.settle();
    expect(f.seen).toHaveLength(calls); expect(f.runs).toHaveLength(1); expect(f.posts).toEqual([]);
  });
  it("an absent allowedUsers keeps admitting every member of an allowed chat, and an empty list admits nobody", async () => {
    const f = await serve();
    for (const value of [update(1), update(2, { from: { id: 8 } }), update(3, { from: { id: 9 }, message_thread_id: 10 })]) {
      expect((await f.post(value)).status).toBe(200); await f.settle();
    }
    expect(f.runs).toHaveLength(3); expect(f.posts).toHaveLength(3);
    const none = await serve({}, { allowedUsers: [] });
    expect((await none.post(update(1))).status).toBe(403);
    await none.settle(); expect(none.seen).toEqual([]); expect(none.posts).toEqual([]);
  });
  it("refuses allowedUsers that are not canonical positive decimal user ids", async () => {
    const createMount = await factory(), botToken = botCredential(), secretToken = secret();
    const options = { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
      upstream: { host: "127.0.0.1", port: 1, token: secret() }, auth: {}, draining: () => false,
      fetch: vi.fn() as unknown as typeof fetch, inbox: new ChannelInbox() };
    for (const allowedUsers of [["-7"], ["07"], ["7.0"], [""], ["9007199254740993"], [7], "7", null]) {
      expect(() => createMount({ ...config(), allowedUsers } as unknown as Channel, options)).toThrow("Telegram channel operation failed");
    }
    expect(options.fetch).not.toHaveBeenCalled();
  });
  it("keys threads by deployment entry chat, forum topic and group member, not message", async () => {
    const f = await serve();
    for (const value of [update(), update(2, { from: { id: 8 } }), update(3, { message_thread_id: 10 }),
      update(4, { message_thread_id: 10 }), update(5, { message_thread_id: 20 }), update(6, { chat: { id: 555, type: "private" } }),
      update(7), update(8, { from: { id: 8 }, message_thread_id: 10 })]) {
      expect((await f.post(value)).status).toBe(200); await f.settle();
    }
    expect(f.runs.map(run => run.threadId)).toEqual(["thread-1", "thread-2", "thread-3", "thread-3", "thread-4", "thread-5", "thread-1", "thread-6"]);
    expect(f.threads.every(t => t.entryId === "greet")).toBe(true);
    const other = await serve({}, { deploymentId: "other" }); await other.post(); await other.settle();
    expect(other.threads[0]?.metadata.channelKey).not.toBe(f.threads[0]?.metadata.channelKey);
    const entry = await serve({}, { entryId: "other" }); await entry.post(update(), { [header]: entry.secretToken }, "/channels/telegram/other"); await entry.settle();
    expect(entry.threads[0]?.metadata.channelKey).not.toBe(f.threads[0]?.metadata.channelKey);
  });
  it("gives two group members separate threads and histories, a DM its own thread, and keeps them across a restart with a durable inbox", async () => {
    const f = await serve({}, {}, true);
    const ada = (id: number) => update(id), bo = (id: number) => update(id, { from: { id: 8 }, text: "Bo" });
    const dm = (id: number) => update(id, { from: { id: 555 }, chat: { id: 555, type: "private" }, text: "Hi" });
    for (const value of [ada(1), bo(2), dm(3)]) { expect((await f.post(value)).status).toBe(200); await f.settle(); }
    expect(f.threads).toHaveLength(3);
    const threadOf = (index: number) => f.runs[index]!.threadId;
    expect(new Set([threadOf(0), threadOf(1), threadOf(2)]).size).toBe(3);
    const inputs = (threadId: string) => f.seen.filter(call => call.method === "POST" && call.path === `/studio/v1/threads/${threadId}/runs`).map(call => call.body.input);
    expect(inputs(threadOf(0))).toEqual(["Ada"]); expect(inputs(threadOf(1))).toEqual(["Bo"]); expect(inputs(threadOf(2))).toEqual(["Hi"]);
    const before = [threadOf(0), threadOf(1), threadOf(2)];
    await f.restart();
    for (const value of [bo(4), ada(5), dm(6)]) { expect((await f.post(value)).status).toBe(200); await f.settle(); }
    expect(f.threads).toHaveLength(3);
    expect([threadOf(4), threadOf(3), threadOf(5)]).toEqual(before);
    expect(inputs(before[0]!)).toEqual(["Ada", "Ada"]); expect(inputs(before[1]!)).toEqual(["Bo", "Bo"]);
  });
  it("sends final output through sendMessage replying to the inbound message in its topic", async () => {
    const f = await serve(); await f.post(update(1, { message_thread_id: 10 })); await f.settle();
    expect(f.posts).toEqual([{ url: `https://api.telegram.org/bot${f.botToken}/sendMessage`,
      body: { chat_id: "-1001", text: "Hello, Ada", message_thread_id: 10, reply_parameters: { message_id: 101 } } }]);
    expect(f.seen.find(call => call.path.endsWith("/runs"))?.body).toMatchObject({ entry: "greet", input: "Ada" });
    expect(f.seen.every(call => call.authorization === `Bearer ${f.upstreamToken}`)).toBe(true);
    expect(JSON.stringify(f.seen)).not.toContain(f.botToken); expect(JSON.stringify(f.seen)).not.toContain(f.secretToken);
  });
  it("sends Markdown output as Telegram HTML", async () => {
    const f = await serve(); f.state.output = "**Done**: 1 < 2"; await f.post(update(1, { message_thread_id: 10 })); await f.settle();
    expect(f.posts.at(-1)?.body).toEqual({ chat_id: "-1001", text: "<b>Done</b>: 1 &lt; 2", parse_mode: "HTML", message_thread_id: 10,
      reply_parameters: { message_id: 101 } });
  });
  it("format plain sends Markdown output unchanged and an unknown format is refused", async () => {
    const f = await serve({}, { format: "plain" } as unknown as Partial<Config>); f.state.output = "**Done**: 1 < 2"; await f.post(); await f.settle();
    expect(f.posts.at(-1)?.body).toEqual({ chat_id: "-1001", text: "**Done**: 1 < 2", reply_parameters: { message_id: 101 } });
    await expect(serve({}, { format: "html" } as unknown as Partial<Config>)).rejects.toThrow("Telegram channel operation failed");
  });
  it("sends the trusted run-body header on the run it creates, and on no other request", async () => {
    const f = await serve(); await f.post(update(1)); await f.settle();
    const creates = f.seen.filter(call => call.method === "POST" && /\/runs(\/stream)?$/.test(call.path));
    expect(creates.length).toBeGreaterThan(0);
    expect(creates.map(call => call.runBody)).toEqual(creates.map(() => "1"));
    expect(f.seen.filter(call => !creates.includes(call)).map(call => call.runBody)).toEqual(f.seen.filter(call => !creates.includes(call)).map(() => undefined));
  });
  it("deduplicates update_id while pending and delivered without delaying acknowledgement", async () => {
    const f = await serve(); f.state.hold = true;
    const responses = await Promise.all([f.post(), f.post(), f.post()]);
    expect(responses.map(r => r.status)).toEqual([200, 200, 200]);
    await vi.waitFor(() => expect(f.runs).toHaveLength(1));
    expect(f.posts).toEqual([]); f.release(); await f.settle();
    await f.post(); await f.settle(); expect(f.runs).toHaveLength(1); expect(f.posts).toHaveLength(1);
  });
  it("recovers committed output from the durable inbox without a new Studio call and retains delivered dedupe", async () => {
    const f = await serve({}, {}, true); f.state.failSend = true;
    await f.post(); await f.settle(); expect(f.posts).toHaveLength(1);
    // The preview stream request may reach Studio just after the run settled; count the calls once it has.
    await vi.waitFor(() => expect(f.seen.some(call => call.path.includes("/stream"))).toBe(true)); const calls = f.seen.length;
    f.state.failSend = false; await f.restart(); await f.settle();
    expect(f.seen).toHaveLength(calls); expect(f.posts).toHaveLength(2); expect(f.runs).toHaveLength(1);
    await f.restart(); await f.post(); await f.settle(); expect(f.posts).toHaveLength(2); expect(f.seen).toHaveLength(calls);
  });
  it("drains before admission and closes held work within the grace period", async () => {
    const f = await serve(); f.state.draining = true;
    expect((await f.post()).status).toBe(503); await f.settle(); expect(f.seen).toEqual([]);
    f.state.draining = false; f.state.hold = true; expect((await f.post()).status).toBe(200);
    await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/join"))).toBe(true));
    await f.close(); await f.settle(); expect(f.posts).toEqual([]);
    expect((await f.post(update(2))).status).toBe(503);
  });
  it.each([false, true])("never exposes provider echoes or transport credentials (throw=%s)", async throwing => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    for (const method of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    const f = await serve(); f.state.failSend = true; f.state.throwSend = throwing;
    const response = await f.post(); await expect(f.settle()).resolves.toBeUndefined();
    expect(lines.join("\n")).toContain("Telegram delivery failed");
    const rendered = await response.text() + lines.join("\n") + maskKnownCredentialValues(`held:${f.botToken}:${f.secretToken}`);
    expect(rendered).not.toContain(f.botToken); expect(rendered).not.toContain(f.secretToken);
  });
  it.each(["threads:search", "threads:create", "threads:create_run", "runs:read"] as const)("preserves bound %s denial", async action => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ [action]: request => { asked.push(request); return { allow: false, status: 403, reason: "Denied" }; } });
    await f.post(); await f.settle(); expect(asked).toHaveLength(1);
    expect(asked[0]?.principal).toEqual({ kind: "channel", id: "channel:telegram:-1001:7" });
    expect(f.seen.some(call => call.method === asked[0]?.method && new URL(call.path, f.url).pathname === asked[0]?.pathname)).toBe(false);
    expect(f.posts).toEqual([]);
  });
  it("forwards auth thread stamps and scopes and refuses malformed ones", async () => {
    const f = await serve({ "*": request => request.operationId === "createThread" ? { allow: true, metadata: { owner: request.principal.id } }
      : request.operationId === "listThreads" ? { allow: true, filter: { owner: request.principal.id } } : { allow: true } });
    await f.post(); await f.settle();
    expect(JSON.parse(String(f.seen.find(c => c.method === "GET")?.scope))).toEqual({ owner: "channel:telegram:-1001:7" });
    expect(JSON.parse(String(f.seen.find(c => c.method === "POST")?.stamp))).toEqual({ owner: "channel:telegram:-1001:7" });
    const bad = await serve({ "threads:create": () => ({ allow: true, metadata: { "omega:owner": "reserved" } }) });
    await bad.post(); await bad.settle(); expect(bad.runs).toEqual([]); expect(bad.posts).toEqual([]);
  });
  it("does not disclose output associated with another Studio thread", async () => {
    const f = await serve(); f.state.mismatch = true; await f.post(); await f.settle(); expect(f.posts).toEqual([]);
  });
  it("keeps bearer and Origin checks outside the exact configured POST", async () => {
    const f = await serve();
    for (const route of ["/studio/v1/info", "/mcp", "/a2a/greet", "/channels/telegram/other", "/channels/telegram/greet/extra"]) expect((await f.post(update(), {}, route)).status).toBe(401);
    expect((await fetch(f.url + "/channels/telegram/greet")).status).toBe(401);
    expect((await f.post(update(), { [header]: f.secretToken, origin: "https://blocked.example" })).status).toBe(403);
    expect(f.seen).toEqual([]);
  });
  it("ignores non-text updates and rejects malformed identities and oversized bodies", async () => {
    const f = await serve();
    for (const value of [{ update_id: 1 }, update(2, { text: undefined }), { update_id: 3, edited_message: update().message }]) expect((await f.post(value)).status).toBe(200);
    for (const value of [{ ...update(), update_id: "1" }, update(2, { message_id: undefined }), update(3, { message_thread_id: "10" }), update(4, { chat: {} })]) expect((await f.post(value)).status).toBe(400);
    expect((await f.post("x".repeat(200_001))).status).toBe(413);
    await f.settle(); expect(f.seen).toEqual([]); expect(f.posts).toEqual([]);
  });
  it("fails invalid configuration without echoing credentials or starting a worker", async () => {
    const createMount = await factory(), botToken = botCredential(), secretToken = secret();
    const options = { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
      upstream: { host: "127.0.0.1", port: 1, token: secret() }, auth: {}, draining: () => false,
      fetch: vi.fn() as unknown as typeof fetch, inbox: new ChannelInbox() };
    for (const value of [{ ...config(), entryId: "bad/entry" }, { ...config(), deploymentId: "" },
      { ...config(), allowedChats: ["not-an-id"] }, { ...config(), secretTokenRef: { env: "MISSING" } }]) {
      expect(() => createMount(value, options)).toThrow("Telegram channel operation failed");
    }
    expect(options.fetch).not.toHaveBeenCalled();
    const start = vi.spyOn(StudioWorkerHost, "start");
    await expect(startAgentServer({ projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: secret(), port: 0, storePath: path.join(await scratch(), "duplicate.sqlite"), telegram: [config(), config()]
    } as AgentServerOptions)).rejects.toThrow("Duplicate channel entryId");
    expect(start).not.toHaveBeenCalled();
  });
  it("resolves credentials before startup, strips all referenced worker env names, wires multiple entries and drains them", async () => {
    await factory();
    const dir = await scratch(), botToken = botCredential(), secretToken = secret();
    const start = vi.spyOn(StudioWorkerHost, "start");
    const server = await startAgentServer({ projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: secret(), port: 0, storePath: path.join(dir, "server.sqlite"),
      env: { ...process.env, FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken, fixture_telegram_bot_token: botToken },
      telegram: [config(), { ...config(), entryId: "other" }]
    } as AgentServerOptions);
    cleanups.push(() => server.close().then(() => undefined));
    const env = start.mock.calls.at(-1)?.[0]?.env;
    expect(env).toBeDefined(); expect(Object.keys(env!).filter(key => /^fixture_telegram_/i.test(key))).toEqual([]);
    for (const entry of ["greet", "other"]) {
      const response = await fetch(`${server.url}/channels/telegram/${entry}`, { method: "POST", headers: { [header]: secretToken }, body: '{"update_id":1}' });
      expect(response.status).toBe(200);
    }
    await server.drain();
    expect((await fetch(`${server.url}/channels/telegram/greet`, { method: "POST", headers: { [header]: secretToken }, body: JSON.stringify(update()) })).status).toBe(503);
  }, 30_000);

  // review #2915 (P1): the worker env scrub uses exactly the reference names the mount resolved.
  it("scrubs the resolved credential names even when a reference's ordinary get disagrees with its own data", async () => {
    await factory();
    const dir = await scratch(), botToken = botCredential(), secretToken = secret();
    const start = vi.spyOn(StudioWorkerHost, "start");
    const decoyRef = new Proxy({ env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, { get: (target, key, receiver) => key === "env" ? "DECOY_NAME" : Reflect.get(target, key, receiver) });
    const server = await startAgentServer({ projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: secret(), port: 0, storePath: path.join(dir, "server.sqlite"),
      env: { ...process.env, FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken, DECOY_NAME: "decoy" },
      telegram: [{ ...config(), botTokenRef: decoyRef }]
    } as AgentServerOptions);
    cleanups.push(() => server.close().then(() => undefined));
    const env = start.mock.calls.at(-1)?.[0]?.env;
    expect(env).toBeDefined();
    expect(Object.keys(env!).filter(key => /^fixture_telegram_/i.test(key))).toEqual([]);
    expect(Object.values(env!)).not.toContain(botToken);
  }, 30_000);

  // review #2915 (P2): a stopped Studio deployment refuses fresh updates before admission (Telegram redelivers a
  // non-2xx webhook), and the same update is admitted once the deployment is resumed; the mount stays open.
  it("refuses updates while the deployment is stopped, before admission, and admits the redelivery after resume", async () => {
    const f = await serve(); f.state.stopped = true;
    const admit = vi.spyOn(ChannelInbox.prototype, "admit");
    const refused = await f.post();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "Deployment stopped" });
    // Nothing was admitted: no inbox record a later retry could find and schedule (review #3408).
    expect(admit).not.toHaveBeenCalled();
    await f.settle(); expect(f.seen).toEqual([]); expect(f.threads).toEqual([]);
    f.state.stopped = false;
    expect((await f.post()).status).toBe(200);
    expect(admit).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(f.posts).toHaveLength(1));
    expect(f.runs).toHaveLength(1);
  });
  it("wires Studio's deployment stop state into the Telegram ingress gate: a message while stopped is held and answered once", async () => {
    await factory();
    const dir = await scratch(), botToken = botCredential(), secretToken = secret();
    // The held reply goes to the Bot API: it is answered here and recorded.
    const realFetch = globalThis.fetch, sent: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://api.telegram.org/")) { sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>); return Response.json({ ok: true, result: { message_id: 901 } }); }
      return realFetch(input, init);
    });
    const server = await startAgentServer({ projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: secret(), port: 0, storePath: path.join(dir, "server.sqlite"),
      env: { ...process.env, OMEGA_DEPLOYMENT_STOPPED: "1", FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
      telegram: [config()]
    } as AgentServerOptions);
    cleanups.push(() => server.close().then(() => undefined));
    const response = await fetch(`${server.url}/channels/telegram/greet`, { method: "POST", headers: { [header]: secretToken }, body: JSON.stringify(update()) });
    // The boot-time stop names its actor through the stop state, so the message is admitted and held, not refused with 503.
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(sent.map(body => body.text)).toEqual([expect.stringMatching(/^This agent is stopped by .+\. It will answer after it is resumed\.$/)]));
  }, 30_000);

  // review #2915 (P2): Node propagates NODE_V8_COVERAGE to child processes even when the worker env omits it, so
  // a credential reference may not name it (any case); the scrub could not keep that value out of the worker.
  it.each([["botTokenRef", "NODE_V8_COVERAGE"], ["secretTokenRef", "NODE_V8_COVERAGE"], ["botTokenRef", "node_v8_coverage"]] as const)(
    "refuses a %s that names %s", async (field, name) => {
      const createMount = await factory(), botToken = botCredential(), secretToken = secret();
      const env = { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken, [name]: field === "botTokenRef" ? botToken : secretToken };
      const options = { env, upstream: { host: "127.0.0.1", port: 1, token: secret() }, auth: {}, draining: () => false,
        fetch: vi.fn() as unknown as typeof fetch, inbox: new ChannelInbox() };
      expect(() => createMount({ ...config(), [field]: { env: name } }, options)).toThrow("Telegram channel operation failed");
    });

  describe("final reply survives a throttle and transient failures", () => {
    const throttled = (retryAfter = 0) => () => Response.json({ ok: false, error_code: 429, description: "Too Many Requests: retry after " + retryAfter,
      parameters: { retry_after: retryAfter } }, { status: 429 });
    const unavailable = () => Response.json({ ok: false, error_code: 502, description: "Bad Gateway" }, { status: 502 });
    const refused = () => Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 });
    it("retries a 429 with retry_after and delivers the reply once", async () => {
      const f = await serve(); f.state.script.push(throttled(0));
      await f.post(); await f.settle();
      expect(f.posts.map(post => post.body.text)).toEqual(["Hello, Ada", "Hello, Ada"]);
    });
    it("retries a 5xx and a transport failure, at most 3 attempts in all, then gives up with one fixed line", async () => {
      const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const f = await serve(); f.state.script.push(unavailable, unavailable, unavailable, unavailable);
      await f.post(); await f.settle();
      expect(f.posts).toHaveLength(3);
      expect(write.mock.calls.filter(call => String(call[0]) === "omega serve: Telegram delivery failed\n")).toHaveLength(1);
      expect(JSON.stringify(write.mock.calls)).not.toContain(f.botToken);
    }, 20_000);
    it("does not retry a refusal that cannot succeed (400)", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const f = await serve(); f.state.script.push(refused);
      await f.post(); await f.settle();
      expect(f.posts).toHaveLength(1);
    });
    it("a chunk that was throttled is sent again, a chunk already delivered never is", async () => {
      const f = await serve(); f.state.output = `${"a".repeat(4096)}\n\n${"b".repeat(100)}`;
      f.state.script.push(() => Response.json({ ok: true, result: { message_id: 900 } }), throttled(0));
      await f.post(); await f.settle();
      const texts = f.posts.map(post => String(post.body.text)[0]);
      expect(texts).toEqual(["a", "b", "b"]);
    });
    it("a private reply of two chunks alerts once: the first chunk notifies and the second is silent", async () => {
      const f = await serve({}, { allowedChats: ["-1001", "555"] }); f.state.output = `${"a".repeat(4096)}\n\n${"b".repeat(100)}`;
      expect((await f.post(update(2, { chat: { id: 555, type: "private" } }))).status).toBe(200); await f.settle();
      const sends = f.posts.filter(post => post.url.endsWith("/sendMessage"));
      expect(sends.map(post => String(post.body.text)[0])).toEqual(["a", "b"]);
      expect(sends.map(post => post.body.disable_notification === true)).toEqual([false, true]);
    });
    it("after a failure that exhausted its attempts, a restart sends only the chunks that were not delivered", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const f = await serve({}, {}, true); f.state.output = `${"a".repeat(4096)}\n\n${"b".repeat(100)}`;
      f.state.script.push(() => Response.json({ ok: true, result: { message_id: 900 } }), refused);
      await f.post(); await f.settle();
      expect(f.posts.map(post => String(post.body.text)[0])).toEqual(["a", "b"]);
      await f.restart(); await f.settle();
      expect(f.posts.map(post => String(post.body.text)[0])).toEqual(["a", "b", "b"]);
    }, 20_000);
    it("shutdown ends the wait before a retry", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const f = await serve(); f.state.script.push(throttled(60));
      await f.post(); await vi.waitFor(() => expect(f.posts).toHaveLength(1));
      const started = Date.now(); await f.close(); await f.settle();
      expect(Date.now() - started).toBeLessThan(5_000); expect(f.posts).toHaveLength(1);
    });
  });
});

describe("Telegram typing indicator", () => {
  const typing = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.url.endsWith("/sendChatAction"));
  // The cue is timer-driven (every 2.5 s without another visible change), so every timer and the clock are faked and the tests step them.
  const realTimeout = globalThis.setTimeout;
  const realNap = (ms = 20) => new Promise<void>(resolve => realTimeout(resolve, ms));
  const useTimers = () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] }); cleanups.push(async () => { vi.useRealTimers(); }); };
  const advance = async (ms: number) => { for (let left = ms; left > 0; left -= 50) { await vi.advanceTimersByTimeAsync(Math.min(50, left)); await realNap(2); } };
  // Every other test turns the indicator off; these use the default.
  const defaults = { indicators: undefined } as unknown as Partial<Config>;

  it("sends typing to the chat and topic when a run starts and repeats every 2.5 s until the reply", async () => {
    useTimers();
    const f = await serve({}, defaults); f.state.hold = true;
    expect((await f.post(update(1, { message_thread_id: 10 }))).status).toBe(200);
    await vi.waitFor(() => expect(typing(f)).toHaveLength(1));
    expect(typing(f)[0]).toEqual({ url: `https://api.telegram.org/bot${f.botToken}/sendChatAction`,
      body: { chat_id: "-1001", action: "typing", message_thread_id: 10 } });
    await advance(2_400); expect(typing(f)).toHaveLength(1);
    await advance(200); await vi.waitFor(() => expect(typing(f)).toHaveLength(2));
    await advance(2_500); await vi.waitFor(() => expect(typing(f)).toHaveLength(3));
    f.release(); await f.settle();
    expect(f.posts.at(-1)?.body).toEqual({ chat_id: "-1001", text: "Hello, Ada", message_thread_id: 10, reply_parameters: { message_id: 101 } });
    const sent = f.posts.length;
    await advance(20_000);
    expect(f.posts).toHaveLength(sent);
  });

  it("indicators: false sends no sendChatAction", async () => {
    useTimers();
    // The default sends one, so the switch below is what keeps it away.
    const on = await serve({}, defaults); await on.post(); await on.settle();
    expect(typing(on)).toHaveLength(1);
    const f = await serve({}, { indicators: false } as unknown as Partial<Config>); f.state.hold = true;
    await f.post(); await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/join"))).toBe(true));
    await advance(20_000);
    f.release(); await f.settle();
    expect(typing(f)).toEqual([]);
    expect(f.posts.map(post => post.url)).toEqual([`https://api.telegram.org/bot${f.botToken}/sendMessage`]);
  });

  it("a failing typing call writes one fixed line and the reply is still sent", async () => {
    useTimers();
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const lines = () => write.mock.calls.map(call => String(call[0])).filter(line => line.includes("Telegram"));
    const f = await serve({}, defaults); f.state.hold = true; f.state.typingFail = true;
    await f.post(); await vi.waitFor(() => expect(typing(f)).toHaveLength(1));
    await vi.waitFor(() => expect(lines()).toEqual(["omega serve: Telegram typing indicator failed\n"]));
    await advance(20_000);
    expect(typing(f)).toHaveLength(1);
    f.release(); await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(f.posts.at(-1)?.body).toEqual({ chat_id: "-1001", text: "Hello, Ada", reply_parameters: { message_id: 101 } });
    expect(lines()).toEqual(["omega serve: Telegram typing indicator failed\n"]);
    expect(JSON.stringify(write.mock.calls)).not.toContain(f.botToken);
  });

  it("a recovered admission with stored output sends no typing", async () => {
    useTimers();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve({}, defaults, true); f.state.failSend = true;
    await f.post(); await f.settle();
    // The run itself showed typing once; its reply was refused and stays stored.
    expect(typing(f)).toHaveLength(1); expect(f.posts).toHaveLength(2);
    const calls = f.seen.length;
    f.state.failSend = false; await f.restart(); await f.settle();
    await advance(20_000);
    expect(f.seen).toHaveLength(calls); expect(f.runs).toHaveLength(1);
    expect(typing(f)).toHaveLength(1);
    expect(f.posts.at(-1)?.url).toBe(`https://api.telegram.org/bot${f.botToken}/sendMessage`); expect(f.posts).toHaveLength(3);
  });

  it("typing repeats stop after 2 minutes, and a close shows one last cue and then no more", async () => {
    useTimers();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const f = await serve({}, defaults); f.state.hold = true;
    await f.post(); await vi.waitFor(() => expect(typing(f)).toHaveLength(1));
    await advance(130_000);
    const sent = typing(f).length;
    // Every 2.5 seconds from the start, up to and including the 2-minute mark: 49 calls at most.
    expect(sent).toBeGreaterThan(40); expect(sent).toBeLessThanOrEqual(49);
    await advance(60_000);
    expect(typing(f)).toHaveLength(sent);
    f.release(); await f.settle();
    expect(f.posts.at(-1)?.body).toMatchObject({ text: "Hello, Ada" });

    const g = await serve({}, defaults); g.state.hold = true;
    await g.post(); await vi.waitFor(() => expect(typing(g)).toHaveLength(1));
    const closed = g.close(); await advance(600); await closed; await g.settle();
    expect(typing(g)).toHaveLength(2); // the cue at the close
    await advance(20_000);
    expect(typing(g)).toHaveLength(2); expect(g.posts).toHaveLength(2);
  });

  it("typing repeats stop while draining or stopped, and one call at most is in flight", async () => {
    useTimers();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    for (const flag of ["draining", "stopped"] as const) {
      const f = await serve({}, defaults); f.state.hold = true;
      await f.post(); await vi.waitFor(() => expect(typing(f)).toHaveLength(1));
      f.state[flag] = true;
      await advance(20_000);
      expect(typing(f)).toHaveLength(1);
      f.state[flag] = false; f.release(); await f.settle();
      expect(f.posts.at(-1)?.body).toMatchObject({ text: "Hello, Ada" });
    }

    const g = await serve({}, defaults); g.state.hold = true; g.state.holdTyping = true;
    await g.post(); await vi.waitFor(() => expect(typing(g)).toHaveLength(1));
    // The first call is still unanswered, so the next cues send nothing.
    await advance(12_000);
    expect(typing(g)).toHaveLength(1);
    g.state.holdTyping = false; for (const answer of g.state.typingHeld.splice(0)) answer();
    await realNap(20);
    await advance(2_600); await vi.waitFor(() => expect(typing(g)).toHaveLength(2));
    g.release(); await g.settle();
    expect(g.posts.at(-1)?.body).toMatchObject({ text: "Hello, Ada" });
  });
});

describe("Telegram channel failed and cancelled runs", () => {
  const PRIVATE = "private Studio error";
  const capture = () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    return lines;
  };
  const joins = (f: Awaited<ReturnType<typeof serve>>) => f.seen.filter(call => call.path.endsWith("/join")).length;
  it('a failed run answers the fixed failed sentence once and marks the item delivered', async () => {
    const lines = capture();
    const f = await serve({}, {}, true); f.state.status = "failed"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(f.posts.map(post => post.body.text)).toEqual(["I could not finish this request because something failed partway through. Send your message again the same way to retry."]);
    expect(f.posts[0]?.body).toMatchObject({ chat_id: "-1001", reply_parameters: { message_id: 101 } });
    const calls = f.seen.length;
    await f.restart(); await f.settle(); await f.post(); await f.settle();
    expect(f.seen).toHaveLength(calls); expect(f.posts).toHaveLength(1); expect(f.runs).toHaveLength(1);
    expect(JSON.stringify(f.posts) + lines.join("")).not.toContain(PRIVATE);
    expect(lines.join("")).not.toContain("Telegram delivery failed");
  });
  it('a cancelled run answers the fixed cancelled sentence', async () => {
    const lines = capture();
    const f = await serve(); f.state.status = "cancelled"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(f.posts.map(post => post.body.text)).toEqual(["This request was stopped before it finished. Send your message again the same way to run it."]);
    expect(JSON.stringify(f.posts) + lines.join("")).not.toContain(PRIVATE);
  });
  it("a restart after the failure reply was recorded re-sends the stored text without joining the run", async () => {
    capture();
    const f = await serve({}, {}, true); f.state.status = "failed"; f.state.output = PRIVATE;
    f.state.script.push(() => Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 }));
    await f.post(); await f.settle();
    expect(f.posts.map(post => post.body.text)).toEqual(["I could not finish this request because something failed partway through. Send your message again the same way to retry."]);
    const before = joins(f), calls = f.seen.length;
    await f.restart(); await f.settle();
    expect(f.posts.map(post => post.body.text)).toEqual(["I could not finish this request because something failed partway through. Send your message again the same way to retry.", "I could not finish this request because something failed partway through. Send your message again the same way to retry."]);
    expect(joins(f)).toBe(before); expect(f.seen).toHaveLength(calls); expect(f.runs).toHaveLength(1);
  });
  it("a waiting run with no approval still stays pending", async () => {
    const lines = capture();
    const f = await serve({}, {}, true); f.state.status = "waiting"; f.state.output = PRIVATE;
    await f.post(); await f.settle();
    expect(f.posts).toEqual([]); expect(lines.join("")).toContain("Telegram delivery failed");
    const before = joins(f);
    await f.restart(); await f.settle();
    expect(joins(f)).toBe(before + 1); expect(f.posts).toEqual([]); expect(f.runs).toHaveLength(1);
  });
});

describe("Telegram re-drive after a transient failure", () => {
  // Only the re-drive's timeouts are driven by hand; intervals and every other clock stay real.
  const useTimeouts = () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); };
  const texts = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.url.endsWith("/sendMessage")).map(post => String(post.body.text));
  it("a Studio 503 on createThread is retried after 30 s and the reply is delivered without a restart", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    useTimeouts(); const f = await serve(); cleanups.push(async () => { vi.useRealTimers(); });
    f.state.createFailures = 1;
    expect((await f.post()).status).toBe(200); await f.settle();
    expect(write).toHaveBeenCalledWith("omega serve: Telegram delivery failed\n");
    expect(texts(f)).toEqual([]); expect(f.threads).toEqual([]);
    await vi.advanceTimersByTimeAsync(29_999); await f.settle();
    expect(texts(f)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1); vi.useRealTimers();
    await vi.waitFor(() => expect(texts(f)).toEqual(["Hello, Ada"]));
    await f.settle();
    expect(f.threads).toHaveLength(1); expect(f.runs).toHaveLength(1);
    expect(write.mock.calls.filter(call => String(call[0]) === "omega serve: Telegram delivery failed\n")).toHaveLength(1);
  });
  it("a reply chunk that failed is re-driven after 30 s from the recorded chunk, without a restart or a second run", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    useTimeouts(); const f = await serve(); cleanups.push(async () => { vi.useRealTimers(); });
    f.state.output = `${"a".repeat(4096)}\n\n${"b".repeat(100)}`;
    f.state.script.push(() => Response.json({ ok: true, result: { message_id: 900 } }),
      () => Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 }));
    await f.post(); await f.settle();
    expect(texts(f).map(text => text[0])).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(30_000); vi.useRealTimers();
    await vi.waitFor(() => expect(texts(f).map(text => text[0])).toEqual(["a", "b", "b"]));
    await f.settle();
    expect(f.runs).toHaveLength(1); expect(f.seen.filter(call => call.path.endsWith("/join"))).toHaveLength(1);
  });
  // The re-drive hands an admission that comes due during a deployment stop to the mount's real stop hold (hold: on
  // createChannelRedrive): nothing runs while the stop lasts, and the hold's next check after the resume runs it once.
  it("a re-drive due while the deployment is stopped is held and runs once on resume", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    useTimeouts(); const f = await serve(); cleanups.push(async () => { vi.useRealTimers(); });
    f.state.createFailures = 1;
    expect((await f.post()).status).toBe(200); await f.settle();
    expect(write).toHaveBeenCalledWith("omega serve: Telegram delivery failed\n");
    expect(f.threads).toEqual([]);
    f.state.stopped = true;
    await vi.advanceTimersByTimeAsync(30_000); vi.useRealTimers(); await f.settle();
    // The hold looks for the end of the stop every 5 s and starts nothing while it lasts.
    await new Promise(resolve => setTimeout(resolve, 5_500)); await f.settle();
    expect(texts(f)).toEqual([]); expect(f.threads).toEqual([]); expect(f.runs).toEqual([]);
    f.state.stopped = false;
    await vi.waitFor(() => expect(texts(f)).toEqual(["Hello, Ada"]), { timeout: 10_000 });
    await f.settle();
    expect(f.threads).toHaveLength(1); expect(f.runs).toHaveLength(1);
    expect(f.seen.filter(call => call.path.endsWith("/join"))).toHaveLength(1);
  }, 30_000);
});

describe("Telegram channelStartedBy metadata", () => {
  it("records the verified from.id in metadata.channelStartedBy without usernames, display names, or message text", async () => {
    const f = await serve();
    expect((await f.post(update(1, {
      from: { id: 7, username: "ada_handle", first_name: "Ada" },
      text: "startedBy:spoof"
    }))).status).toBe(200);
    await f.settle();
    expect((await f.post(update(2, {
      from: { id: 555, username: "grace_handle", first_name: "Grace" },
      chat: { id: 555, type: "private" },
      text: "userId=spoof"
    }))).status).toBe(200);
    await f.settle();
    const starts = f.seen.filter(call => call.method === "POST" && /^\/studio\/v1\/threads\/[^/]+\/runs$/.test(call.path));
    expect(starts).toHaveLength(2);
    expect(starts[0]!.body.metadata).toEqual({
      channelInboxAdmission: expect.stringMatching(/^[a-f0-9]{64}$/),
      channelStartedBy: { channel: "Telegram", userId: "7" }
    });
    expect(starts[1]!.body.metadata).toEqual({
      channelInboxAdmission: expect.stringMatching(/^[a-f0-9]{64}$/),
      channelStartedBy: { channel: "Telegram", userId: "555" }
    });
  });

  it("omits metadata.channelStartedBy when from is absent even with a positive chat id", async () => {
    const f = await serve();
    expect((await f.post(update(3, { from: undefined, chat: { id: 555, type: "channel" }, text: "Announcement" }))).status).toBe(200);
    await f.settle();
    const starts = f.seen.filter(call => call.method === "POST" && /^\/studio\/v1\/threads\/[^/]+\/runs$/.test(call.path));
    expect(starts).toHaveLength(1);
    expect(starts[0]!.body.metadata).toEqual({
      channelInboxAdmission: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(Object.hasOwn(starts[0]!.body.metadata as Record<string, unknown>, "channelStartedBy")).toBe(false);
  });

  it.each([
    ["Telegram service account 777000", 777000],
    ["GroupAnonymousBot 1087968824", 1087968824],
    ["Channel_Bot 136817688", 136817688]
  ])("omits metadata.channelStartedBy for %s", async (_label, systemId) => {
    const f = await serve();
    expect((await f.post(update(4, { from: { id: systemId }, text: "System post" }))).status).toBe(200);
    await f.settle();
    const starts = f.seen.filter(call => call.method === "POST" && /^\/studio\/v1\/threads\/[^/]+\/runs$/.test(call.path));
    expect(starts).toHaveLength(1);
    expect(starts[0]!.body.metadata).toEqual({
      channelInboxAdmission: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(Object.hasOwn(starts[0]!.body.metadata as Record<string, unknown>, "channelStartedBy")).toBe(false);
  });

  it("omits metadata.channelStartedBy when the message carries own sender_chat and ignores inherited sender_chat", async () => {
    const f = await serve();
    expect((await f.post(update(5, {
      from: { id: 7 },
      sender_chat: { id: -100999, type: "channel" },
      text: "Posted as channel"
    }))).status).toBe(200);
    await f.settle();
    Object.defineProperty(Object.prototype, "sender_chat", { configurable: true, value: { id: -100999, type: "channel" } });
    try {
      expect((await f.post(update(6, { from: { id: 7 }, text: "Posted as user" }))).status).toBe(200);
      await f.settle();
    } finally {
      Reflect.deleteProperty(Object.prototype, "sender_chat");
    }
    const starts = f.seen.filter(call => call.method === "POST" && /^\/studio\/v1\/threads\/[^/]+\/runs$/.test(call.path));
    expect(starts).toHaveLength(2);
    expect(starts[0]!.body.metadata).toEqual({
      channelInboxAdmission: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(Object.hasOwn(starts[0]!.body.metadata as Record<string, unknown>, "channelStartedBy")).toBe(false);
    expect(starts[1]!.body.metadata).toEqual({
      channelInboxAdmission: expect.stringMatching(/^[a-f0-9]{64}$/),
      channelStartedBy: { channel: "Telegram", userId: "7" }
    });
  });

  it("starts and posts the same run count with and without channelStartedBy (its auth requests carry no run metadata)", async () => {
    const runWithPolicy = async (extra: Record<string, unknown>, denyRunCreate: boolean) => {
      const asked: Array<{ operationId: string; resource: string; action: string; principal: ServeAuthRequest["principal"] }> = [];
      const f = await serve({
        "*": request => {
          asked.push({ operationId: request.operationId, resource: request.resource, action: request.action, principal: request.principal });
          if (denyRunCreate && request.resource === "threads" && request.action === "create_run") {
            return { allow: false, status: 403, reason: "Denied" };
          }
          if (request.operationId === "createThread") return { allow: true, metadata: { owner: request.principal.id } };
          if (request.operationId === "listThreads") return { allow: true, filter: { owner: request.principal.id } };
          return { allow: true };
        }
      }, { streaming: false } as unknown as Partial<Channel>);
      expect((await f.post(update(10, { from: { id: 7 }, text: "Check", ...extra }))).status).toBe(200);
      await f.settle();
      const start = f.seen.find(call => call.method === "POST" && /^\/studio\/v1\/threads\/[^/]+\/runs$/.test(call.path));
      return { asked, runCount: f.runs.length, postCount: f.posts.length, metadata: start?.body.metadata as Record<string, unknown> | undefined };
    };
    const allowedWith = await runWithPolicy({}, false);
    const allowedWithout = await runWithPolicy({ sender_chat: { id: -100999, type: "channel" } }, false);
    expect(allowedWith.metadata?.channelStartedBy).toEqual({ channel: "Telegram", userId: "7" });
    expect(Object.hasOwn(allowedWithout.metadata ?? {}, "channelStartedBy")).toBe(false);
    expect(allowedWith.asked).toEqual(allowedWithout.asked);
    expect(allowedWith.runCount).toBe(1);
    expect(allowedWithout.runCount).toBe(1);
    expect(allowedWith.postCount).toBe(1);
    expect(allowedWithout.postCount).toBe(1);

    const deniedWith = await runWithPolicy({}, true);
    const deniedWithout = await runWithPolicy({ sender_chat: { id: -100999, type: "channel" } }, true);
    expect(deniedWith.asked).toEqual(deniedWithout.asked);
    expect(deniedWith.runCount).toBe(0);
    expect(deniedWithout.runCount).toBe(0);
    expect(deniedWith.postCount).toBe(0);
    expect(deniedWithout.postCount).toBe(0);
  });
});
