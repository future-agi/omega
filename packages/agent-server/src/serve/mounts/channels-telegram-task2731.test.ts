import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { resetBuckets } from "./channel-cue.js";
import { ChannelInbox, type ChannelInboxItem } from "./channel-inbox.js";
import { createTelegramChannelMount } from "./channels-telegram.js";
import type { ServeMountContext } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  resetBuckets(); // the per-chat message bucket is shared process-wide; each fixture starts with a full one
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const token = (id = "123456789") => `${id}:${randomBytes(24).toString("base64url")}`;
// The typing indicator is tested in channels-telegram.test.ts; these sends are the replies alone.
const config = { indicators: false, deploymentId: "task2731", entryId: "greet", allowedChats: ["-1001"],
  botTokenRef: { env: "BOT" }, secretTokenRef: { env: "SECRET" } };
const update = (id: number, topic?: number) => ({ update_id: id, message: {
  message_id: id + 100, chat: { id: -1001, type: "supergroup" }, from: { id: 7 }, text: "hello",
  ...(topic === undefined ? {} : { message_thread_id: topic })
} });
type Thread = { id: string; entryId: string; metadata: Record<string, unknown> };
type Run = { id: string; entryId: string; threadId: string; status: string; metadata: unknown };
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

/** All transports are in-process fakes, including Studio. Only SQLite uses the filesystem. */
async function fixture(auth: ServeAuthHandlers = {}) {
  const root = fileURLToPath(new URL("../../../../../.omega/task-2731/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "review-fixture-"));
  const store = await StudioDevStore.open({ location: path.join(dir, "inbox.sqlite") });
  cleanups.push(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const state = { botToken: token(), secret: randomBytes(24).toString("hex"), draining: false,
    output: "reply", failSend: false, failJoin: false, wrongThread: false };
  const threads: Thread[] = [], runs: Run[] = [];
  const calls: Array<{ method: string; pathname: string }> = [];
  const sends: Array<{ url: string; text: string }> = [];
  // Studio's createThread idempotency expires; it is not a permanent conversation binding.
  const idempotency = new Map<string, Thread>();
  const runIdempotency = new Map<string, Run>();
  const transport: typeof fetch = async (url, init) => {
    init?.signal?.throwIfAborted();
    const pathname = new URL(String(url)).pathname, method = init?.method ?? "GET";
    calls.push({ method, pathname });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (pathname === "/studio/v1/threads" && method === "GET") {
      const query = new URL(String(url)).searchParams;
      const metadata = JSON.parse(query.get("metadata") ?? "{}");
      const matches = threads.filter(t => t.entryId === query.get("entry") && t.metadata.channelKey === metadata.channelKey);
      // A copy is intentionally first, just as Studio's default updatedAt-desc order can return it.
      return Response.json({ threads: matches, total: matches.length, nextOffset: null });
    }
    if (pathname === "/studio/v1/threads" && method === "POST") {
      const key = new Headers(init?.headers).get("idempotency-key")!;
      const replay = idempotency.get(key);
      if (replay) return Response.json(replay, { status: 201 });
      const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata };
      threads.push(thread); idempotency.set(key, thread);
      return Response.json(thread, { status: 201 });
    }
    const getThread = /^\/studio\/v1\/threads\/([^/]+)$/.exec(pathname);
    if (getThread && method === "GET") {
      const thread = threads.find(t => t.id === getThread[1]);
      return thread ? Response.json({ ...thread, ...(state.wrongThread ? { id: "foreign" } : {}) })
        : Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 });
    }
    const onThread = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(pathname);
    if (onThread) {
      if (method === "GET") return Response.json({ runs: runs.filter(r => r.threadId === onThread[1]) });
      const key = new Headers(init?.headers).get("idempotency-key")!;
      const replay = runIdempotency.get(key);
      if (replay) return Response.json(replay, { status: 202 });
      const run = { id: `run-${runs.length + 1}`, entryId: "greet", threadId: onThread[1]!, status: "succeeded", metadata: body.metadata };
      runs.push(run); runIdempotency.set(key, run); return Response.json(run, { status: 202 });
    }
    const getRun = /^\/studio\/v1\/runs\/([^/]+)(\/join)?$/.exec(pathname);
    if (getRun) {
      if (getRun[2] && state.failJoin) return Response.json({ error: { code: "fixture", message: "join unavailable" } }, { status: 500 });
      return Response.json({ ...runs.find(r => r.id === getRun[1]), output: state.output });
    }
    throw new Error(`Unexpected local Studio route: ${method} ${pathname}`);
  };
  vi.stubGlobal("fetch", vi.fn(transport));
  const botFetch: typeof fetch = async (url, init) => {
    init?.signal?.throwIfAborted();
    const body = JSON.parse(String(init?.body));
    sends.push({ url: String(url), text: body.text });
    return Response.json(state.failSend || body.text === "" ? { ok: false } : { ok: true, result: { message_id: 900 } });
  };
  const make = () => createTelegramChannelMount(config, {
    env: { BOT: state.botToken, SECRET: state.secret }, upstream: { host: "127.0.0.1", port: 1, token: "local-only" },
    auth, draining: () => state.draining, fetch: botFetch, inbox: new ChannelInbox({ store })
  });
  let mount = make();
  cleanups.push(() => mount.close(0));
  const post = async (id = 1, topic?: number) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(update(id, topic)))]), {
      headers: { "x-telegram-bot-api-secret-token": state.secret }
    }) as IncomingMessage;
    let status = 0;
    await mount.handle({ req, res: { headersSent: false, destroyed: false }, cors: {},
      sendJson: (code: number) => { status = code; } } as unknown as ServeMountContext);
    return status;
  };
  const records = () => store.sqlite.prepare("SELECT record FROM serve_channel_inbox ORDER BY rowid").all()
    .map(row => JSON.parse(String(row.record)) as ChannelInboxItem);
  const copy = () => { const original = threads.find(t => t.id === "thread-1")!;
    threads.unshift({ ...original, id: "copy", metadata: { ...original.metadata } }); };
  return { state, threads, runs, sends, calls, post, records, copy, store, idempotency,
    settle: () => mount.settled(), close: (grace = 0) => mount.close(grace),
    restart: async (botToken = state.botToken) => { await mount.close(0); state.botToken = botToken; mount = make(); } };
}

describe("task2731 Telegram review regressions", () => {
  it.each(["draining", "stopping"] as const)("finishes acknowledged queued work during %s grace after run authorization", async mode => {
    const entered = gate(), blocked = gate();
    cleanups.push(async () => { blocked.release(); });
    let authorizations = 0;
    const f = await fixture({ "threads:create_run": async () => {
      if (++authorizations === 1) { entered.release(); await blocked.promise; }
      return { allow: true };
    } });
    expect(await f.post(1)).toBe(200); await entered.promise;
    expect(await f.post(2)).toBe(200);
    let closed: Promise<void> | undefined;
    if (mode === "draining") f.state.draining = true; else closed = f.close(5_000);
    expect(await f.post(3)).toBe(503);
    blocked.release(); await f.settle(); await closed;
    expect(f.runs).toHaveLength(2); expect(f.sends).toHaveLength(2);
    expect(f.records().map(r => r.state)).toEqual(["delivered", "delivered"]);
    f.state.draining = false; await f.restart(); await f.settle();
    expect(f.runs).toHaveLength(2);
  });

  it("still aborts an admitted authorization when shutdown grace expires", async () => {
    const entered = gate(), blocked = gate();
    cleanups.push(async () => { blocked.release(); });
    const f = await fixture({ "threads:create_run": async () => { entered.release(); await blocked.promise; return { allow: true }; } });
    await f.post(); await entered.promise; await f.close(); blocked.release(); await f.settle();
    expect(f.runs).toEqual([]); expect(f.sends).toEqual([]); expect(await f.post(2)).toBe(503);
  });

  it("isolates colliding update ids across bots but retains dedupe across token rotation", async () => {
    const f = await fixture(), originalToken = f.state.botToken;
    await f.post(); await f.settle();
    await f.restart(token()); await f.post(); await f.settle();
    expect(f.runs).toHaveLength(1);
    await f.restart(token("987654321")); await f.post(); await f.settle();
    expect(f.runs).toHaveLength(2);
    expect(f.runs.map(r => r.threadId)).toEqual(["thread-1", "thread-1"]);
    expect(new Set(f.records().map(r => r.installation)).size).toBe(2);
    expect(JSON.stringify(f.records())).not.toContain(originalToken);
    expect(JSON.stringify(f.records())).not.toContain(f.state.botToken);
  });

  it("does not replay the previous bot's pending output through a replacement bot", async () => {
    const f = await fixture(); f.state.failSend = true;
    await f.post(); await f.settle(); expect(f.sends).toHaveLength(1);
    f.state.failSend = false; await f.restart(token("987654321")); await f.settle();
    expect(f.sends).toHaveLength(1);
    await f.post(); await f.settle(); expect(f.runs).toHaveLength(2);
    expect(f.records().map(r => r.state)).toEqual(["admitted", "delivered"]);
    await f.restart(token()); await f.settle();
    expect(f.records().map(r => r.state)).toEqual(["delivered", "delivered"]);
    expect(f.runs).toHaveLength(2);
  });

  it.each(["not-a-bot-token-at-all", "0123456789:abcdefghijklmnop", "-123456789:abcdefghijklmnop", "123456789:bad secret"])("rejects malformed bot identity without echoing token (%s)", bad => {
    expect(() => createTelegramChannelMount(config, { env: { BOT: bad, SECRET: "a".repeat(32) },
      upstream: { host: "127.0.0.1", port: 1, token: "local-only" }, draining: () => false
    })).toThrow(/^Telegram channel operation failed$/);
  });

  it("recovers the exact persisted thread even when a metadata-identical copy lists first", async () => {
    const f = await fixture(); f.state.failJoin = true;
    await f.post(); await f.settle(); expect(f.records()[0]).toMatchObject({ threadId: "thread-1", runId: "run-1" });
    f.copy(); f.idempotency.clear(); f.state.failJoin = false;
    const before = f.calls.length; await f.restart(); await f.settle();
    expect(f.records()[0]?.state).toBe("delivered"); expect(f.runs).toHaveLength(1);
    expect(f.calls.slice(before)).toContainEqual({ method: "GET", pathname: "/studio/v1/threads/thread-1" });
    expect(f.calls.slice(before)).not.toContainEqual({ method: "GET", pathname: "/studio/v1/threads" });
  });

  it("keeps new admissions on their durable binding after copying, idempotency expiry and inbox pruning", async () => {
    const f = await fixture(); await f.post(); await f.settle(); f.copy(); f.idempotency.clear();
    // Delivery retention is independent of the conversation's lifetime.
    f.store.sqlite.exec("DELETE FROM serve_channel_inbox");
    await f.restart(); await f.post(2); await f.settle();
    expect(f.runs.map(r => r.threadId)).toEqual(["thread-1", "thread-1"]);
    expect(f.threads).toHaveLength(2);
    await f.post(3, 10); await f.settle();
    expect(f.runs[2]?.threadId).not.toBe("thread-1");
  });

  it("fails closed on ambiguous legacy metadata instead of choosing a copy", async () => {
    const f = await fixture(); await f.post(); await f.settle(); f.copy(); f.idempotency.clear();
    // Simulate an installation predating durable thread bindings, with both original and copy.
    f.store.sqlite.exec("DELETE FROM serve_channel_inbox_cursors");
    await f.restart(); await f.post(2); await f.settle();
    expect(f.runs).toHaveLength(1); expect(f.records()[1]).toMatchObject({ state: "admitted", runAttempted: false });
  });

  it.each(["missing", "mismatched", "denied"] as const)("does not substitute a copied thread when the recorded thread is %s", async mode => {
    let deny = false;
    const f = await fixture({ "threads:read": () => ({ allow: !deny }) });
    f.state.failJoin = true; await f.post(); await f.settle(); f.copy();
    if (mode === "missing") f.threads.splice(f.threads.findIndex(t => t.id === "thread-1"), 1);
    if (mode === "mismatched") f.state.wrongThread = true;
    if (mode === "denied") deny = true;
    f.state.failJoin = false; await f.restart(); await f.settle();
    expect(f.sends).toEqual([]); expect(f.runs).toHaveLength(1);
    expect(f.records()[0]?.state).toBe("admitted");
  });

  it("commits empty output as delivered with the no-answer line and never an invalid empty send, including stored-output recovery", async () => {
    const f = await fixture(); f.state.output = "";
    await f.post(); await f.settle();
    expect(f.sends.map(send => send.text)).toEqual(["No answer was written this time. Send your message again to retry."]);
    expect(f.records()[0]).toMatchObject({ output: "", state: "delivered" });
    // Simulate a crash after output persistence but before delivery marking.
    const record = { ...f.records()[0]!, state: "admitted" };
    f.store.sqlite.prepare("UPDATE serve_channel_inbox SET record = ?").run(JSON.stringify(record));
    // The simulated crash also lost the reply progress, so recovery may tell the user once more (at least once), never with an empty text.
    await f.restart(); await f.settle(); await f.post(); await f.settle();
    expect(f.records()[0]).toMatchObject({ output: "", state: "delivered" });
    expect(f.sends.length).toBeLessThanOrEqual(2); expect(f.sends.every(send => send.text !== "")).toBe(true); expect(f.runs).toHaveLength(1);
  });
});
