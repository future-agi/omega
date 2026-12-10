import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { ChannelInbox } from "./channel-inbox.js";
import { createWhatsAppChannelMount } from "./channels-whatsapp.js";
import { SERVE_MOUNTS } from "./index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const secret = () => randomBytes(32).toString("hex");
const REFUSAL = "I can't read that file";
const MIB = 1024 * 1024;
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const pdf = Buffer.from("%PDF-1.4 fixture");
const opus = Buffer.from("OggS fixture voice");
const CDN = "https://lookaside.fbsbx.com/whatsapp_business/attachments/";
const text = (id: string, body = "Ada") => ({ id, from: "15550001111", type: "text", text: { body } });
const hook = (messages: unknown[], phoneNumberId = "123456789") => ({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: phoneNumberId }, messages } }] }] });

type Download = { status?: number; body?: Buffer | (() => ReadableStream<Uint8Array>); type?: string; location?: string; hang?: boolean };
type Media = { url?: string; mime_type?: string; file_size?: number; status?: number };
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
async function serve(media?: { maxBytes?: number; maxItems?: number; timeoutMs?: number }, inbox = new ChannelInbox()) {
  const upstreamToken = secret(), appSecret = secret(), accessToken = secret();
  const studio: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [], runs: Array<{ id: string; entryId: string; threadId: string }> = [];
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET", body = raw ? JSON.parse(raw) : {};
      studio.push({ method, path: url.pathname, body });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") return reply({ threads, total: threads.length, nextOffset: null });
      if (url.pathname === "/studio/v1/threads" && method === "POST") { const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata }; threads.push(thread); return reply(thread, 201); }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") { const run = { id: `run-${runs.length + 1}`, entryId: "greet", threadId: start[1]!, status: "running", output: null }; runs.push(run); return reply(run, 202); }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) return reply({ ...runs.find(run => run.id === join[1]), status: "succeeded", output: "Seen" });
      reply({ error: { code: "not_found", message: "no" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const sent: string[] = [], requested: Array<{ url: string; authorization: string | null }> = [];
  const medias = new Map<string, Media>(), downloads = new Map<string, Download>();
  const transport: typeof fetch = async (input, init) => {
    const url = String(input), authorization = new Headers(init?.headers).get("authorization");
    requested.push({ url, authorization });
    if (url.endsWith("/messages")) { sent.push(JSON.parse(String(init?.body)).text.body); return Response.json({ messages: [{ id: "wamid.out" }] }); }
    const lookup = /^https:\/\/graph\.facebook\.com\/v[0-9.]+\/([^/?]+)$/.exec(url);
    if (lookup) {
      const info = medias.get(decodeURIComponent(lookup[1]!));
      return info === undefined ? Response.json({ error: { message: `echo:${accessToken}` } }, { status: 404 })
        : Response.json({ id: lookup[1], messaging_product: "whatsapp", ...info }, { status: info.status ?? 200 });
    }
    const download = downloads.get(url);
    if (download === undefined) return new Response("echo:" + accessToken, { status: 404 });
    if (download.hang) return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error(`aborted:${accessToken}`))));
    if (download.location !== undefined) return new Response(null, { status: download.status ?? 302, headers: { location: download.location } });
    return new Response(typeof download.body === "function" ? download.body() : (download.body ?? Buffer.alloc(0)), { status: download.status ?? 200, headers: { "content-type": download.type ?? "application/octet-stream" } });
  };
  const mount = createWhatsAppChannelMount({ deploymentId: "fixture", entryId: "greet", phoneNumberId: "123456789", allowedNumbers: ["15550001111"],
    verifyTokenRef: { env: "FIXTURE_WA_VERIFY" }, appSecretRef: { env: "FIXTURE_WA_SECRET" }, accessTokenRef: { env: "FIXTURE_WA_ACCESS" } },
  { env: { FIXTURE_WA_VERIFY: secret(), FIXTURE_WA_SECRET: appSecret, FIXTURE_WA_ACCESS: accessToken }, upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: {},
    draining: () => false, fetch: transport, inbox, ...(media === undefined ? {} : { media }) } as never);
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(secret()).digest("hex")}`,
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: {},
    mounts: [{ name: "whatsapp-media", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  cleanups.push(async () => { await front.close(100); await mount.close(100); });
  const post = async (messages: unknown[], phoneNumberId?: string) => { const raw = JSON.stringify(hook(messages, phoneNumberId));
    const response = await fetch(`http://127.0.0.1:${front.port}/channels/whatsapp/greet`, { method: "POST",
      headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", appSecret).update(raw).digest("hex")}` }, body: raw });
    await mount.settled(); return response; };
  const runInput = () => studio.find(call => call.path.endsWith("/runs") && call.method === "POST")?.body.input;
  const add = (id: string, info: Media, download: Download) => { medias.set(id, { url: `${CDN}${id}`, ...info }); downloads.set(`${CDN}${id}`, download); };
  return { accessToken, appSecret, upstreamToken, studio, runs, sent, requested, medias, downloads, post, runInput, add, mount };
}
const media = (id: string, kind: string, extra: Record<string, unknown> = {}, from = "15550001111", mid = `wamid.${kind}.${id}`) =>
  ({ id: mid, from, type: kind, [kind]: { id, ...extra } });
const refused = (f: Awaited<ReturnType<typeof serve>>) => { expect(f.runs).toHaveLength(0); expect(f.runInput()).toBeUndefined(); expect(f.sent).toEqual([REFUSAL]); };

describe("WhatsApp inbound media", () => {
  it("reads an image as an inline image part", async () => {
    const f = await serve(); f.add("1001", { mime_type: "image/png", file_size: png.length }, { body: png, type: "image/png" });
    expect((await f.post([media("1001", "image", { mime_type: "image/png" })])).status).toBe(200);
    expect(f.runInput()).toEqual([{ type: "image", data: png.toString("base64"), mimeType: "image/png" }]); expect(f.sent).toEqual(["Seen"]);
  });
  it("reads a pdf document with its filename and a lowercased media type", async () => {
    const f = await serve(); f.add("1002", { mime_type: "application/pdf" }, { body: pdf });
    await f.post([media("1002", "document", { mime_type: "Application/PDF", filename: "Invoice 7.pdf" })]);
    expect(f.runInput()).toEqual([{ type: "file", data: pdf.toString("base64"), mimeType: "application/pdf", filename: "Invoice 7.pdf" }]);
  });
  it("reads a voice note and a sticker", async () => {
    const f = await serve(); f.add("1003", { mime_type: "audio/ogg; codecs=opus" }, { body: opus }); f.add("1004", { mime_type: "image/webp" }, { body: png });
    await f.post([media("1003", "audio", { mime_type: "audio/ogg; codecs=opus", voice: true })]);
    expect(f.runInput()).toEqual([{ type: "audio", data: opus.toString("base64"), mimeType: "audio/ogg" }]);
    const g = await serve(); g.add("1004", { mime_type: "image/webp" }, { body: png });
    await g.post([media("1004", "sticker", { mime_type: "image/webp" })]);
    // Its bytes are a PNG: the part is labelled image/png, not the declared image/webp.
    expect(g.runInput()).toEqual([{ type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
  });
  it("puts a caption before the media as a text part", async () => {
    const f = await serve(); f.add("1005", { mime_type: "image/png" }, { body: png });
    await f.post([media("1005", "image", { mime_type: "image/png", caption: "Look at this" })]);
    expect(f.runInput()).toEqual([{ type: "text", text: "Look at this" }, { type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
  });
  it("starts a run for a media-only message and keeps a text message as plain input", async () => {
    const f = await serve(); f.add("1006", { mime_type: "audio/ogg" }, { body: opus });
    expect((await f.post([media("1006", "audio", { mime_type: "audio/ogg" })])).status).toBe(200); expect(f.runs).toHaveLength(1);
    const g = await serve(); await g.post([text("wamid.t1")]);
    expect(g.runInput()).toBe("Ada"); expect(g.requested.map(call => call.url).filter(url => !url.endsWith("/messages"))).toEqual([]);
  });
  it("fetches the media URL from the Graph API, then the bytes, with the access token", async () => {
    const f = await serve(); f.add("1007", { mime_type: "application/pdf" }, { body: pdf });
    await f.post([media("1007", "document", { mime_type: "application/pdf" })]);
    const calls = f.requested.filter(call => !call.url.endsWith("/messages"));
    expect(calls.map(call => call.url)).toEqual([expect.stringMatching(/^https:\/\/graph\.facebook\.com\/v[0-9.]+\/1007$/), `${CDN}1007`]);
    expect(calls.every(call => call.authorization === `Bearer ${f.accessToken}`)).toBe(true);
    expect(JSON.stringify(f.runInput())).not.toMatch(/https?:|"url"|"uri"/);
  });
  it("refuses an item over 10 MiB, declared or streamed, with one fixed reply and no run", async () => {
    const f = await serve(); f.add("2001", { mime_type: "application/pdf", file_size: 10 * MIB + 1 }, { body: pdf });
    await f.post([media("2001", "document", { mime_type: "application/pdf" })]); refused(f); expect(f.requested.some(call => call.url.startsWith(CDN))).toBe(false);
    const g = await serve(); g.add("2002", { mime_type: "application/pdf" }, { body: Buffer.alloc(10 * MIB + 1, 1) });
    await g.post([media("2002", "document", { mime_type: "application/pdf" })]); refused(g);
  });
  it("lowers the limits on request and never raises them", async () => {
    const low = await serve({ maxBytes: 4 }); low.add("2003", { mime_type: "application/pdf" }, { body: pdf });
    await low.post([media("2003", "document", { mime_type: "application/pdf" })]); refused(low);
    const high = await serve({ maxBytes: 100 * MIB, maxItems: 99 }); high.add("2004", { mime_type: "application/pdf" }, { body: Buffer.alloc(10 * MIB + 1, 1) });
    await high.post([media("2004", "document", { mime_type: "application/pdf" })]); refused(high);
  });
  it("refuses more than 4 items in one message, and fewer when configured lower", async () => {
    const f = await serve();
    for (const id of ["3001", "3002", "3003", "3004", "3005"]) f.add(id, { mime_type: "image/png" }, { body: png });
    const many = { id: "wamid.many", from: "15550001111", type: "image", image: { id: "3001", mime_type: "image/png" }, document: { id: "3002", mime_type: "application/pdf" },
      audio: { id: "3003", mime_type: "audio/ogg" }, sticker: { id: "3004", mime_type: "image/webp" }, video: { id: "3005", mime_type: "video/mp4" } };
    await f.post([many]); refused(f);
    const lower = await serve({ maxItems: 1 }); for (const id of ["3001", "3003"]) lower.add(id, { mime_type: "image/png" }, { body: png });
    await lower.post([{ id: "wamid.two", from: "15550001111", type: "image", image: { id: "3001", mime_type: "image/png" }, audio: { id: "3003", mime_type: "audio/ogg" } }]); refused(lower);
  });
  it.each([
    ["a zip document", "document", { mime_type: "application/zip" }],
    ["an svg document", "document", { mime_type: "image/svg+xml" }],
    ["a video", "video", { mime_type: "video/mp4" }],
    ["a document with no media type and an octet-stream body", "document", {}]
  ])("refuses %s", async (_name, kind, extra) => {
    const f = await serve(); f.add("4001", { mime_type: (extra as { mime_type?: string }).mime_type ?? "application/octet-stream" }, { body: pdf });
    await f.post([media("4001", kind, extra)]); refused(f);
  });
  it("refuses on a failed lookup, a failed download, an unknown media id and a bad media id without echoing the platform", async () => {
    const f = await serve(); f.medias.set("5001", { status: 500 }); f.add("5002", { mime_type: "application/pdf" }, { status: 500 });
    for (const [n, id] of [[1, "5001"], [2, "5002"], [3, "5003"], [4, "../x"]] as const) await f.post([media(id, "document", { mime_type: "application/pdf" }, "15550001111", `wamid.f${n}`)]);
    expect(f.runs).toHaveLength(0); expect(f.sent).toEqual([REFUSAL, REFUSAL, REFUSAL, REFUSAL]); expect(JSON.stringify(f.sent)).not.toContain(f.accessToken);
  });
  it("refuses a download that does not finish within the timeout and starts no run", async () => {
    const f = await serve({ timeoutMs: 50 }); f.add("6001", { mime_type: "application/pdf" }, { hang: true });
    await f.post([media("6001", "document", { mime_type: "application/pdf" })]); refused(f);
  });
  it("refuses a redirect to another host and never requests it or sends it the token", async () => {
    const f = await serve(); f.add("7001", { mime_type: "application/pdf" }, { location: "https://evil.example/steal" });
    await f.post([media("7001", "document", { mime_type: "application/pdf" })]); refused(f);
    expect(f.requested.some(call => call.url.includes("evil.example"))).toBe(false);
  });
  it.each(["https://evil.example/file", "http://lookaside.fbsbx.com/file", "https://lookaside.fbsbx.com.evil.example/file", "https://user:pw@lookaside.fbsbx.com/file"])(
    "refuses a media URL the Graph API names on another host or scheme: %s", async url => {
      const f = await serve(); f.medias.set("8001", { url, mime_type: "application/pdf" }); f.downloads.set(url, { body: pdf });
      await f.post([media("8001", "document", { mime_type: "application/pdf" })]); refused(f);
      expect(f.requested.some(call => call.url === url)).toBe(false);
    });
  it("never lets the access token reach the run input, Studio, logs or replies", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    for (const method of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    const ok = await serve(); ok.add("9001", { mime_type: "application/pdf" }, { body: pdf });
    await ok.post([media("9001", "document", { mime_type: "application/pdf" })]);
    const bad = await serve(); bad.add("9002", { mime_type: "application/pdf" }, { hang: true }); bad.medias.set("9003", { status: 500 });
    await bad.post([media("9003", "document", { mime_type: "application/pdf" })]);
    for (const f of [ok, bad]) {
      const rendered = JSON.stringify([f.studio, f.sent]) + lines.join("\n");
      expect(rendered).not.toContain(f.accessToken); expect(rendered).not.toContain(f.appSecret);
    }
  });
  it("reads a 9 MiB document, past Studio's default 200,000-byte limit once encoded, under the channel run-body limit", async () => {
    const g = await serve(); g.add("9102", { mime_type: "application/pdf" }, { body: Buffer.concat([pdf, Buffer.alloc(9 * MIB, 7)]) });
    await g.post([media("9102", "document", { mime_type: "application/pdf" })]);
    expect(g.runs).toHaveLength(1); expect(g.sent).toEqual(["Seen"]);
  }, 60_000);
});

describe("WhatsApp inbound media: budget, types, requests and authorisation (r2)", () => {
  it("stops reading a download at the 10 MiB item limit, whatever the server sends", async () => {
    const pulled = { bytes: 0 };
    const body = () => new ReadableStream<Uint8Array>({ pull(controller) {
      if (pulled.bytes >= 20 * MIB) { controller.close(); return; }
      const chunk = new Uint8Array(65_536).fill(32); if (pulled.bytes === 0) chunk.set(pdf);
      pulled.bytes += chunk.byteLength; controller.enqueue(chunk);
    } });
    const f = await serve(); f.add("9201", { mime_type: "application/pdf" }, { body });
    await f.post([media("9201", "document", { mime_type: "application/pdf" })]); refused(f);
    // The read crosses the limit by one chunk to see it, and the stream may pull one more ahead.
    expect(pulled.bytes).toBeLessThanOrEqual(10 * MIB + 3 * 65_536);
  });
  it("does not download a second item whose declared size passes the room the first one left", async () => {
    // A first item at the 10 MiB item limit is about 13.3 MiB as base64, leaving under 2 MiB of the 16 MiB run request.
    const body = Buffer.concat([pdf, Buffer.alloc(10 * MIB - pdf.byteLength, 32)]), second = Buffer.concat([pdf, Buffer.alloc(3 * MIB, 32)]);
    const f = await serve(); f.add("9301", { mime_type: "application/pdf", file_size: body.length }, { body }); f.add("9302", { mime_type: "audio/ogg", file_size: second.length }, { body: second });
    await f.post([{ id: "wamid.two", from: "15550001111", type: "document", document: { id: "9301", mime_type: "application/pdf" }, audio: { id: "9302", mime_type: "audio/ogg" } }]);
    refused(f); expect(f.requested.some(call => call.url === `${CDN}9302`)).toBe(false);
    // The first item was looked up and downloaded; the second was only looked up, and its Graph size refused it before download.
    expect(f.requested.filter(call => !call.url.endsWith("/messages")).map(call => call.url)).toEqual([
      expect.stringMatching(/^https:\/\/graph\.facebook\.com\/v[0-9.]+\/9301$/), `${CDN}9301`, expect.stringMatching(/^https:\/\/graph\.facebook\.com\/v[0-9.]+\/9302$/)]);
  }, 60_000);
  it.each([
    ["a pdf sent as image/png", "image", { mime_type: "image/png" }, { mime_type: "image/png" }, pdf],
    ["png bytes the Graph API calls image/svg+xml", "image", { mime_type: "image/png" }, { mime_type: "image/svg+xml" }, png],
    ["html bytes sent as application/pdf", "document", { mime_type: "application/pdf" }, { mime_type: "application/pdf" }, Buffer.from("<html><body>x</body></html>")]
  ])("refuses %s: the bytes decide the type", async (_name, kind, declared, graph, body) => {
    const f = await serve(); f.add("9401", graph, { body, type: "application/octet-stream" });
    await f.post([media("9401", kind, declared)]); refused(f);
  });
  it("reads from a realistic CDN URL with a query string and requests exactly that URL", async () => {
    const url = "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1201562434&ext=1716213441&hash=ATtWq9vX3k0Yh2Xk_mQ";
    const f = await serve(); f.medias.set("9501", { url, mime_type: "application/pdf" }); f.downloads.set(url, { body: pdf });
    await f.post([media("9501", "document", { mime_type: "application/pdf" })]);
    expect(f.requested.filter(call => !call.url.endsWith("/messages")).map(call => call.url)).toEqual([expect.stringMatching(/\/9501$/), url]);
    expect(f.runInput()).toEqual([{ type: "file", data: pdf.toString("base64"), mimeType: "application/pdf" }]);
  });
  it("makes no Graph request for a malformed media id", async () => {
    const f = await serve(); f.add("../x", { mime_type: "application/pdf" }, { body: pdf });
    await f.post([media("../x", "document", { mime_type: "application/pdf" })]); refused(f);
    expect(f.requested.filter(call => !call.url.endsWith("/messages"))).toEqual([]);
  });
  it.each([
    ["a number not in allowedNumbers", "15559999999", undefined],
    ["another business number (phone_number_id)", "15550001111", "999999999"]
  ])("media from %s makes no lookup, no download, no reply and no inbox row", async (_name, from, phoneNumberId) => {
    const inbox = new ChannelInbox(), admitAll = vi.spyOn(inbox, "admitAll"), admit = vi.spyOn(inbox, "admit");
    const f = await serve(undefined, inbox); f.add("9601", { mime_type: "application/pdf" }, { body: pdf });
    await f.post([media("9601", "document", { mime_type: "application/pdf" }, from)], phoneNumberId);
    expect(f.requested).toEqual([]); expect(f.sent).toEqual([]); expect(f.studio).toEqual([]);
    expect(admit).not.toHaveBeenCalled();
    expect(admitAll.mock.calls.every(([batch]) => batch.length === 0)).toBe(true);
  });
  it("a download cut off by shutdown sends no reply and leaves the message admitted", async () => {
    const inbox = new ChannelInbox(), admitAll = vi.spyOn(inbox, "admitAll");
    const f = await serve(undefined, inbox); f.add("9701", { mime_type: "application/pdf" }, { hang: true });
    const sending = f.post([media("9701", "document", { mime_type: "application/pdf" })]);
    await vi.waitFor(() => expect(f.requested.some(call => call.url === `${CDN}9701`)).toBe(true));
    await f.mount.close(0); await sending;
    const item = admitAll.mock.results[0]!.value[0] as ReturnType<ChannelInbox["admit"]>;
    expect(f.sent).toEqual([]); expect(f.runs).toHaveLength(0);
    expect(inbox.get(item)).toMatchObject({ state: "admitted", runAttempted: false });
  });
});
