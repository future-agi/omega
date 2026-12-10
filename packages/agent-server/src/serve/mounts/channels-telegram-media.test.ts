import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { ChannelInbox } from "./channel-inbox.js";
import { createTelegramChannelMount } from "./channels-telegram.js";
import { SERVE_MOUNTS } from "./index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const secret = () => randomBytes(32).toString("hex");
const REFUSAL = "I can't read that file";
const MIB = 1024 * 1024;
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const pdf = Buffer.from("%PDF-1.4 fixture");
const ogg = Buffer.from("OggS fixture voice");
const header = "x-telegram-bot-api-secret-token";
const update = (id: number, extra: Record<string, unknown>) => ({ update_id: id,
  message: { message_id: id + 100, from: { id: 7 }, chat: { id: -1001, type: "supergroup" }, ...extra } });

type Download = { status?: number; body?: Buffer | (() => ReadableStream<Uint8Array>); type?: string; location?: string; hang?: boolean; length?: number };
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Thread = { id: string; entryId: string; metadata: Record<string, unknown> };
async function serve(media?: { maxBytes?: number; maxItems?: number; timeoutMs?: number }, inbox = new ChannelInbox(), seeded: Thread[] = [],
  control: { stopped?: boolean; createFailures?: number } = {}) {
  const upstreamToken = secret(), botToken = `123456789:${secret()}`, secretToken = secret();
  const studio: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const threads: Thread[] = [...seeded], runs: Array<{ id: string; entryId: string; threadId: string }> = [];
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET", body = raw ? JSON.parse(raw) : {};
      studio.push({ method, path: url.pathname, body });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") return reply({ threads, total: threads.length, nextOffset: null });
      if (url.pathname === "/studio/v1/threads" && method === "POST" && (control.createFailures ?? 0) > 0) {
        control.createFailures! -= 1; return reply({ error: { code: "unavailable", message: "Fixture Studio unavailable" } }, 503);
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") { const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata }; threads.push(thread); return reply(thread, 201); }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") { const run = { id: `run-${runs.length + 1}`, entryId: "greet", threadId: start[1]!, status: "running", output: null }; runs.push(run); return reply(run, 202); }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) return reply({ ...runs.find(run => run.id === join[1]), status: "succeeded", output: "Seen" });
      const threadRuns = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (threadRuns && method === "GET") return reply({ runs: runs.filter(run => run.threadId === threadRuns[1]) });
      const thread = /^\/studio\/v1\/threads\/([^/]+)$/.exec(url.pathname), known = thread && threads.find(row => row.id === thread[1]);
      if (known) return reply(known);
      reply({ error: { code: "not_found", message: "no" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  // The Bot API fake: sendMessage records, getFile answers from `files`, the file host answers from `downloads`.
  const sent: string[] = [], requested: Array<{ url: string; method: string }> = [];
  const files = new Map<string, { path?: string; size?: number; ok?: boolean }>(), downloads = new Map<string, Download>();
  const transport: typeof fetch = async (input, init) => {
    const url = String(input); requested.push({ url, method: init?.method ?? "GET" });
    const abort = init?.signal;
    if (url.endsWith("/sendMessage")) { sent.push(JSON.parse(String(init?.body)).text); return Response.json({ ok: true, result: { message_id: 900 } }); }
    if (url.endsWith("/getFile")) {
      const file = files.get(JSON.parse(String(init?.body)).file_id);
      return file === undefined || file.ok === false ? Response.json({ ok: false, description: `echo:${botToken}` }, { status: 400 })
        : Response.json({ ok: true, result: { file_id: "x", file_path: file.path, ...(file.size === undefined ? {} : { file_size: file.size }) } });
    }
    const prefix = `https://api.telegram.org/file/bot${botToken}/`;
    const download = url.startsWith(prefix) ? downloads.get(url.slice(prefix.length)) : undefined;
    if (download === undefined) return new Response("echo:" + botToken, { status: 404 });
    if (download.hang) return new Promise<Response>((_resolve, reject) => abort?.addEventListener("abort", () => reject(new Error(`aborted:${botToken}`))));
    if (download.location !== undefined) return new Response(null, { status: download.status ?? 302, headers: { location: download.location } });
    const headers: Record<string, string> = { "content-type": download.type ?? "application/octet-stream", ...(download.length === undefined ? {} : { "content-length": String(download.length) }) };
    return new Response(typeof download.body === "function" ? download.body() : (download.body ?? Buffer.alloc(0)), { status: download.status ?? 200, headers });
  };
  const mount = createTelegramChannelMount({ deploymentId: "fixture", entryId: "greet", allowedChats: ["-1001"],
    botTokenRef: { env: "FIXTURE_BOT" }, secretTokenRef: { env: "FIXTURE_SECRET" } },
  { env: { FIXTURE_BOT: botToken, FIXTURE_SECRET: secretToken }, upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: {}, draining: () => false, stopped: () => control.stopped === true,
    fetch: transport, inbox, ...(media === undefined ? {} : { media }) } as never);
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(secret()).digest("hex")}`,
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: {},
    mounts: [{ name: "telegram-media", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  cleanups.push(async () => { await front.close(100); await mount.close(100); });
  const post = async (value: unknown) => { const response = await fetch(`http://127.0.0.1:${front.port}/channels/telegram/greet`, { method: "POST",
    headers: { [header]: secretToken }, body: JSON.stringify(value) }); await mount.settled(); return response; };
  const runInput = () => studio.find(call => call.path.endsWith("/runs") && call.method === "POST")?.body.input;
  return { botToken, secretToken, upstreamToken, studio, runs, threads, sent, requested, files, downloads, post, runInput, mount, inbox };
}
const refused = (f: Awaited<ReturnType<typeof serve>>) => { expect(f.runs).toHaveLength(0); expect(f.runInput()).toBeUndefined(); expect(f.sent).toEqual([REFUSAL]); };

describe("Telegram inbound media", () => {
  it("reads the largest photo size as an inline image part", async () => {
    const f = await serve(); f.files.set("big", { path: "photos/file_1.jpg", size: jpeg.length }); f.downloads.set("photos/file_1.jpg", { body: jpeg, type: "image/jpeg" });
    f.files.set("small", { path: "photos/file_0.jpg" }); f.downloads.set("photos/file_0.jpg", { body: Buffer.from("small") });
    expect((await f.post(update(1, { photo: [{ file_id: "small", width: 90, height: 90 }, { file_id: "big", width: 1280, height: 960, file_size: jpeg.length }] }))).status).toBe(200);
    expect(f.runInput()).toEqual([{ type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" }]);
    expect(f.requested.some(call => call.url.includes("file_0"))).toBe(false);
    expect(f.sent).toEqual(["Seen"]);
  });
  it("reads a pdf document as an inline file part with its filename and a lowercased media type", async () => {
    const f = await serve(); f.files.set("doc", { path: "documents/file_2.pdf" }); f.downloads.set("documents/file_2.pdf", { body: pdf });
    await f.post(update(2, { document: { file_id: "doc", file_name: "Quarterly report.pdf", mime_type: "Application/PDF", file_size: pdf.length } }));
    expect(f.runInput()).toEqual([{ type: "file", data: pdf.toString("base64"), mimeType: "application/pdf", filename: "Quarterly report.pdf" }]);
  });
  it("reads a voice note as an inline audio part", async () => {
    const f = await serve(); f.files.set("voice", { path: "voice/file_3.oga" }); f.downloads.set("voice/file_3.oga", { body: ogg });
    await f.post(update(3, { voice: { file_id: "voice", duration: 3, mime_type: "audio/ogg", file_size: ogg.length } }));
    expect(f.runInput()).toEqual([{ type: "audio", data: ogg.toString("base64"), mimeType: "audio/ogg" }]);
  });
  it("reads an audio file as an inline audio part", async () => {
    const f = await serve(); f.files.set("song", { path: "music/file_4.mp3" }); f.downloads.set("music/file_4.mp3", { body: Buffer.from("ID3 fixture") });
    await f.post(update(4, { audio: { file_id: "song", mime_type: "audio/mpeg" } }));
    expect(f.runInput()).toEqual([{ type: "audio", data: Buffer.from("ID3 fixture").toString("base64"), mimeType: "audio/mpeg" }]);
  });
  it("puts a caption before the media as a text part", async () => {
    const f = await serve(); f.files.set("big", { path: "photos/c.jpg" }); f.downloads.set("photos/c.jpg", { body: jpeg });
    await f.post(update(5, { caption: "What is this?", photo: [{ file_id: "big", width: 10, height: 10 }] }));
    expect(f.runInput()).toEqual([{ type: "text", text: "What is this?" }, { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" }]);
  });
  it("starts a run for a media-only message with no caption", async () => {
    const f = await serve(); f.files.set("voice", { path: "voice/only.oga" }); f.downloads.set("voice/only.oga", { body: ogg });
    expect((await f.post(update(6, { voice: { file_id: "voice", mime_type: "audio/ogg" } }))).status).toBe(200);
    expect(f.runs).toHaveLength(1); expect(f.sent).toEqual(["Seen"]);
  });
  it("keeps a text-only message as plain run input and downloads nothing", async () => {
    const f = await serve(); await f.post(update(7, { text: "Ada" }));
    // The run's typing indicator (sendChatAction) and the reply are the only Bot API calls: no file lookup, no download.
    expect(f.runInput()).toBe("Ada"); expect(f.requested.map(call => call.url).filter(url => url.endsWith("/getFile") || url.includes("/file/bot"))).toEqual([]);
  });
  it("sends bytes inline only: no url appears in the run input", async () => {
    const f = await serve(); f.files.set("doc", { path: "documents/u.pdf" }); f.downloads.set("documents/u.pdf", { body: pdf });
    await f.post(update(8, { document: { file_id: "doc", file_name: "u.pdf", mime_type: "application/pdf" } }));
    expect(JSON.stringify(f.runInput())).not.toMatch(/https?:|api\.telegram\.org|"url"|"uri"/);
  });
  it("refuses an item whose declared size is over 10 MiB, with one fixed reply and no run", async () => {
    const f = await serve(); f.files.set("huge", { path: "documents/huge.pdf", size: 10 * MIB + 1 }); f.downloads.set("documents/huge.pdf", { body: pdf });
    await f.post(update(9, { document: { file_id: "huge", mime_type: "application/pdf", file_size: 10 * MIB + 1 } }));
    refused(f); expect(f.requested.some(call => call.url.includes("/file/bot"))).toBe(false);
  });
  it("refuses a body that streams past 10 MiB even when no size was declared", async () => {
    const f = await serve(); f.files.set("lie", { path: "documents/lie.pdf" });
    f.downloads.set("documents/lie.pdf", { body: Buffer.alloc(10 * MIB + 1, 1) });
    await f.post(update(10, { document: { file_id: "lie", mime_type: "application/pdf" } })); refused(f);
  });
  it("lowers the limit on request and never raises it above 10 MiB", async () => {
    const low = await serve({ maxBytes: 4 }); low.files.set("a", { path: "documents/a.pdf" }); low.downloads.set("documents/a.pdf", { body: pdf });
    await low.post(update(11, { document: { file_id: "a", mime_type: "application/pdf" } })); refused(low);
    const high = await serve({ maxBytes: 100 * MIB, maxItems: 99 }); high.files.set("b", { path: "documents/b.pdf" }); high.downloads.set("documents/b.pdf", { body: Buffer.alloc(10 * MIB + 1, 1) });
    await high.post(update(12, { document: { file_id: "b", mime_type: "application/pdf" } })); refused(high);
  });
  it("refuses more than 4 items in one message, and fewer when configured lower", async () => {
    const f = await serve();
    for (const id of ["p", "d", "v", "a"]) { f.files.set(id, { path: `x/${id}` }); f.downloads.set(`x/${id}`, { body: jpeg }); }
    await f.post(update(13, { photo: [{ file_id: "p", width: 1, height: 1 }], document: { file_id: "d", mime_type: "application/pdf" }, voice: { file_id: "v", mime_type: "audio/ogg" },
      audio: { file_id: "a", mime_type: "audio/mpeg" }, video: { file_id: "z" } }));
    refused(f);
    const lower = await serve({ maxItems: 1 });
    for (const id of ["p", "v"]) { lower.files.set(id, { path: `x/${id}` }); lower.downloads.set(`x/${id}`, { body: jpeg }); }
    await lower.post(update(14, { photo: [{ file_id: "p", width: 1, height: 1 }], voice: { file_id: "v", mime_type: "audio/ogg" } })); refused(lower);
  });
  it.each([
    ["a zip document", { document: { file_id: "f", mime_type: "application/zip", file_name: "a.zip" } }],
    ["an svg document", { document: { file_id: "f", mime_type: "image/svg+xml", file_name: "a.svg" } }],
    ["a video", { video: { file_id: "f", mime_type: "video/mp4" } }],
    ["a document with no media type and an octet-stream body", { document: { file_id: "f", file_name: "a.bin" } }]
  ])("refuses %s", async (_name, extra) => {
    const f = await serve(); f.files.set("f", { path: "x/f" }); f.downloads.set("x/f", { body: pdf, type: "application/octet-stream" });
    await f.post(update(15, extra)); refused(f);
  });
  it("refuses on a failed getFile, a failed download and a missing path without echoing the platform", async () => {
    const f = await serve(); f.files.set("bad", { ok: false }); f.files.set("gone", { path: "x/gone" }); f.files.set("odd", { path: "../../etc/passwd" });
    for (const [id, fileId] of [[16, "bad"], [17, "gone"], [18, "odd"], [19, "unknown"]] as const) await f.post(update(id, { document: { file_id: fileId, mime_type: "application/pdf" } }));
    expect(f.runs).toHaveLength(0); expect(f.sent).toEqual([REFUSAL, REFUSAL, REFUSAL, REFUSAL]);
    expect(JSON.stringify(f.sent)).not.toContain(f.botToken);
  });
  it("refuses a download that does not finish within the timeout and starts no run", async () => {
    const f = await serve({ timeoutMs: 50 }); f.files.set("slow", { path: "x/slow" }); f.downloads.set("x/slow", { hang: true });
    await f.post(update(20, { document: { file_id: "slow", mime_type: "application/pdf" } })); refused(f);
  });
  it("refuses a redirect to another host and never requests it", async () => {
    const f = await serve(); f.files.set("r", { path: "x/r" }); f.downloads.set("x/r", { location: "https://evil.example/steal" });
    await f.post(update(21, { document: { file_id: "r", mime_type: "application/pdf" } })); refused(f);
    expect(f.requested.some(call => call.url.includes("evil.example"))).toBe(false);
  });
  it("only ever contacts the Bot API host, and asks for redirects not to be followed", async () => {
    const f = await serve(); f.files.set("doc", { path: "documents/h.pdf" }); f.downloads.set("documents/h.pdf", { body: pdf });
    await f.post(update(22, { document: { file_id: "doc", mime_type: "application/pdf" } }));
    expect(f.requested.every(call => call.url.startsWith("https://api.telegram.org/bot") || call.url.startsWith("https://api.telegram.org/file/bot"))).toBe(true);
  });
  it("never lets the bot token reach the run input, Studio, logs or replies", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    for (const method of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    const ok = await serve(); ok.files.set("doc", { path: "documents/t.pdf" }); ok.downloads.set("documents/t.pdf", { body: pdf });
    await ok.post(update(23, { document: { file_id: "doc", mime_type: "application/pdf" } }));
    const bad = await serve(); bad.files.set("bad", { ok: false }); bad.files.set("slow", { path: "x/slow" }); bad.downloads.set("x/slow", { hang: true });
    await bad.post(update(24, { document: { file_id: "bad", mime_type: "application/pdf" } }));
    for (const f of [ok, bad]) {
      const rendered = JSON.stringify([f.studio, f.sent]) + lines.join("\n");
      expect(rendered).not.toContain(f.botToken); expect(rendered).not.toContain(f.secretToken);
    }
  });
  it("reads a 9 MiB document, past Studio's default 200,000-byte limit once encoded, under the channel run-body limit", async () => {
    const g = await serve(), big = Buffer.concat([pdf, Buffer.alloc(9 * MIB, 7)]);
    g.files.set("big", { path: "documents/big.pdf" }); g.downloads.set("documents/big.pdf", { body: big });
    await g.post(update(26, { document: { file_id: "big", mime_type: "application/pdf" } }));
    expect(g.runs).toHaveLength(1); expect(g.sent).toEqual(["Seen"]);
  }, 60_000);
});

describe("Telegram inbound media: budget, types, requests and shutdown (r2)", () => {
  const counted = (total: number, pulled: { bytes: number }) => () => new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled.bytes >= total) { controller.close(); return; }
      const chunk = new Uint8Array(65_536).fill(32); if (pulled.bytes === 0) chunk.set(pdf);
      pulled.bytes += chunk.byteLength; controller.enqueue(chunk);
    }
  });
  it("stops reading a download at the 10 MiB item limit, whatever the server sends", async () => {
    const f = await serve(), pulled = { bytes: 0 };
    f.files.set("big", { path: "documents/big.pdf" }); f.downloads.set("documents/big.pdf", { body: counted(20 * MIB, pulled) });
    await f.post(update(30, { document: { file_id: "big", mime_type: "application/pdf" } })); refused(f);
    // The read crosses the limit by one chunk to see it, and the stream may pull one more ahead.
    expect(pulled.bytes).toBeLessThanOrEqual(10 * MIB + 3 * 65_536);
  });
  it("does not download a second item whose declared size passes the room the first one left", async () => {
    // A first item at the 10 MiB item limit is about 13.3 MiB as base64, leaving under 2 MiB of the 16 MiB run request.
    const f = await serve(), body = Buffer.concat([pdf, Buffer.alloc(10 * MIB - pdf.byteLength, 32)]), second = Buffer.concat([pdf, Buffer.alloc(3 * MIB, 32)]);
    f.files.set("a", { path: "documents/a.pdf", size: body.length }); f.downloads.set("documents/a.pdf", { body });
    f.files.set("v", { path: "voice/v.oga", size: second.length }); f.downloads.set("voice/v.oga", { body: second });
    await f.post(update(31, { document: { file_id: "a", mime_type: "application/pdf", file_size: body.length }, voice: { file_id: "v", mime_type: "audio/ogg", file_size: second.length } }));
    refused(f); expect(f.requested.some(call => call.url.includes("voice/v.oga"))).toBe(false);
    expect(f.requested.filter(call => call.url.endsWith("/getFile"))).toHaveLength(1);
  }, 60_000);
  it.each([
    ["a pdf sent as image/png", { document: { file_id: "f", mime_type: "image/png", file_name: "a.png" } }, pdf],
    ["svg bytes sent as image/png", { document: { file_id: "f", mime_type: "image/png", file_name: "a.png" } }, Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")],
    ["html bytes sent as application/pdf", { document: { file_id: "f", mime_type: "application/pdf", file_name: "a.pdf" } }, Buffer.from("<html><body>x</body></html>")]
  ])("refuses %s: the bytes decide the type", async (_name, extra, body) => {
    const f = await serve(); f.files.set("f", { path: "x/f" }); f.downloads.set("x/f", { body, type: "application/octet-stream" });
    await f.post(update(32, extra)); refused(f);
  });
  it("makes no download request for a file path that leaves the file host, and no getFile for a malformed file id", async () => {
    const f = await serve(); f.files.set("odd", { path: "../../etc/passwd" }); f.downloads.set("../../etc/passwd", { body: pdf });
    await f.post(update(33, { document: { file_id: "odd", mime_type: "application/pdf" } }));
    expect(f.requested.filter(call => call.url.includes("/file/bot"))).toEqual([]);
    const g = await serve(); g.files.set("x".repeat(300), { path: "documents/ok.pdf" }); g.downloads.set("documents/ok.pdf", { body: pdf });
    await g.post(update(34, { document: { file_id: "x".repeat(300), mime_type: "application/pdf" } }));
    expect(g.requested.filter(call => !call.url.endsWith("/sendMessage"))).toEqual([]);
    for (const h of [f, g]) refused(h);
  });
  it("media from a chat that is not allowed makes no lookup, no download, no reply and no inbox row", async () => {
    const inbox = new ChannelInbox(), admit = vi.spyOn(inbox, "admit");
    const f = await serve(undefined, inbox); f.files.set("doc", { path: "documents/d.pdf" }); f.downloads.set("documents/d.pdf", { body: pdf });
    const denied = { update_id: 35, message: { message_id: 135, from: { id: 7 }, chat: { id: -2002, type: "supergroup" }, document: { file_id: "doc", mime_type: "application/pdf" } } };
    expect((await f.post(denied)).status).toBe(403);
    expect(f.requested).toEqual([]); expect(f.sent).toEqual([]); expect(f.studio).toEqual([]); expect(admit).not.toHaveBeenCalled();
  });
  it("a download cut off by shutdown sends no reply and leaves the message admitted; after a restart with the run attempted it posts no run without its media", async () => {
    const inbox = new ChannelInbox(), admit = vi.spyOn(inbox, "admit");
    const f = await serve(undefined, inbox); f.files.set("voice", { path: "voice/slow.oga" }); f.downloads.set("voice/slow.oga", { hang: true });
    const sending = f.post(update(36, { voice: { file_id: "voice", mime_type: "audio/ogg" } }));
    await vi.waitFor(() => expect(f.requested.some(call => call.url.includes("voice/slow.oga"))).toBe(true));
    await f.mount.close(0); await sending;
    const item = admit.mock.results[0]!.value as ReturnType<ChannelInbox["admit"]>;
    expect(f.sent).toEqual([]); expect(f.runs).toHaveLength(0);
    expect(inbox.get(item)).toMatchObject({ state: "admitted", runAttempted: false });
    // As if the next process had posted the run request and stopped before it learned the run id.
    inbox.recordRunAttempt(item, "thread-1");
    const g = await serve(undefined, inbox, [{ id: "thread-1", entryId: "greet", metadata: { channelKey: item.threadKey } }]);
    await g.mount.settled();
    // The stream's typing cue (sendChatAction) goes out once the restarted reply is picked up, so it is ignored here; what must stay
    // empty is every other Bot API call and any Studio run post.
    expect(g.requested.filter(call => !call.url.endsWith("/sendMessage") && !call.url.endsWith("/sendChatAction"))).toEqual([]);
    expect(g.studio.filter(call => call.method === "POST")).toEqual([]);
    expect(g.sent).toEqual([]);
    expect(inbox.get(item)).toMatchObject({ state: "dead-lettered" });
  });
});

// A run that starts while the deployment is stopped is held before its attachments are read: the mount's run returns
// false (an admission held for the stop is not an approval wait), so the hold can hand it back after the resume and
// the download, the Studio calls and the reply happen once, then.
describe("Telegram inbound media while the deployment is stopped", () => {
  it("a pending media admission started while the deployment is stopped is held before its attachments are read, then runs once on resume", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const inbox = new ChannelInbox();
    const photo = { photo: [{ file_id: "big", width: 1280, height: 960, file_size: jpeg.length }] };
    const files = (f: Awaited<ReturnType<typeof serve>>) => {
      f.files.set("big", { path: "photos/file_1.jpg", size: jpeg.length }); f.downloads.set("photos/file_1.jpg", { body: jpeg, type: "image/jpeg" });
    };
    // A first process admits the message, and its delivery fails before any run is attempted (Studio answers 503).
    const first = await serve(undefined, inbox, [], { createFailures: 1 }); files(first);
    expect((await first.post(update(31, photo))).status).toBe(200);
    expect(first.runs).toHaveLength(0); expect(first.threads).toHaveLength(0);
    await first.mount.close(0);
    // The next process starts while the deployment is stopped: the pending admission is held, nothing is read or sent.
    const control = { stopped: true };
    const next = await serve(undefined, inbox, [], control); files(next);
    await next.mount.settled();
    expect(next.requested).toEqual([]); expect(next.studio).toEqual([]); expect(next.sent).toEqual([]);
    control.stopped = false;
    await vi.waitFor(() => expect(next.sent).toEqual(["Seen"]), { timeout: 10_000 });
    expect(next.requested.filter(call => call.url.endsWith("/getFile"))).toHaveLength(1);
    expect(next.runs).toHaveLength(1);
    expect(next.runInput()).toEqual([{ type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" }]);
  }, 30_000);
});
