import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { SERVE_MOUNTS } from "./index.js";
import { ChannelInbox } from "./channel-inbox.js";
import type { ServeMount } from "./types.js";

// Fixtures: a fake Studio with a run stream that emits `messages` frames and a join held until released, plus a stand-in Bot
// Framework behind the mount's fetch option. The 1.5-second interval is driven by faked setInterval and Date only.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
const nap = (ms = 60) => new Promise<void>(resolve => setTimeout(resolve, ms));
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SERVICE = "https://smba.trafficmanager.net/teams/";
const ACTIVITIES = SERVICE + "v3/conversations/a%3Afixture/activities";
const config = (extra: Record<string, unknown> = {}) => ({ indicators: false, deploymentId: "fixture-deployment", entryId: "greet", appId: "fixture-app", tenantId: "tenant-fixture",
  allowedTenants: ["tenant-fixture"], allowedUsers: ["aad-one"], appPasswordRef: { env: "FIXTURE_TEAMS_APP_PASSWORD" }, ...extra });
function bearer() {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture-key" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: "https://api.botframework.com", aud: "fixture-app",
    exp: Math.floor(Date.now() / 1000) + 3600, nbf: Math.floor(Date.now() / 1000) - 10 })).toString("base64url");
  return `Bearer ${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), pair.privateKey).toString("base64url")}`;
}
const personal = (id = "act-1", chat = "a:fixture") => ({ type: "message", id, channelId: "msteams", serviceUrl: SERVICE,
  conversation: { id: chat, conversationType: "personal", tenantId: "tenant-fixture" }, channelData: { tenant: { id: "tenant-fixture" } },
  from: { id: "teams-one", aadObjectId: "aad-one" }, recipient: { id: "28:fixture-app" }, text: "Compare plan A and plan B" });
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
type Factory = (config: Record<string, unknown>, options: { env: NodeJS.ProcessEnv; upstream: { host: string; port: number; token: string };
  auth: unknown; draining: () => boolean; fetch: typeof fetch; inbox: ChannelInbox }) => Mount;
async function factory(): Promise<Factory> {
  const modulePath = "./channels-teams.ts";
  const module = await import(modulePath).catch(() => undefined);
  expect(module?.createTeamsChannelMount, "Teams channel mount must be implemented").toBeTypeOf("function");
  return module!.createTeamsChannelMount;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Frame = { text?: string | null; callId?: string; retracted?: boolean };
type Posted = { method: string; url: string; body: Record<string, unknown> };
async function serve(options: { channel?: Record<string, unknown> } = {}) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const createMount = await factory();
  const token = secret(), upstreamToken = secret(), password = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [];
  const posts: Posted[] = [];
  const state = { hold: true, output: "Plan A costs less than plan B.", refuseFinal: false, refuseAll: false, refusePut: false };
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
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId, threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const answer = () => { try { reply({ ...run, status: "succeeded", output: state.output }); } catch { /* connection gone */ } };
        if (state.hold) held.push(answer); else answer(); return;
      }
      if (/^\/studio\/v1\/runs\/([^/]+)\/stream$/.test(url.pathname) && method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n"); for (const frame of backlog) res.write(frame);
        streams.push(res); return;
      }
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const transport: typeof fetch = async (url, init) => {
    const href = String(url);
    if (href === "https://login.botframework.com/v1/.well-known/openidconfiguration") return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (href === "https://login.botframework.com/v1/.well-known/keys") return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "fixture-key" }] });
    if (href === "https://login.microsoftonline.com/tenant-fixture/oauth2/v2.0/token") return Response.json({ access_token: secret(), expires_in: 3600 });
    if (!href.startsWith(SERVICE + "v3/")) throw new Error("Unexpected fixture request");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>, method = init?.method ?? "GET";
    posts.push({ method, url: href, body });
    const info = (body.entities as Array<Record<string, unknown>> | undefined)?.[0];
    if (state.refusePut && method === "PUT") return Response.json({ error: "refused" }, { status: 400 });
    if (state.refuseAll && method === "POST" && info !== undefined) return Response.json({ error: "refused" }, { status: 400 });
    if (state.refuseFinal && info?.streamType === "final") return Response.json({ error: "refused" }, { status: 400 });
    if (info?.streamType === "streaming" && info.streamId === undefined) return Response.json({ id: "stream-1" }, { status: 201 });
    if (info?.streamType === "streaming") return Response.json({}, { status: 202 });
    return Response.json({ id: method === "PUT" ? String(body.id) : "reply-one" });
  };
  const make = () => createMount(config(options.channel), { env: { FIXTURE_TEAMS_APP_PASSWORD: password },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => false, fetch: transport, inbox: new ChannelInbox() });
  const mount = make();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: boundAuth,
    mounts: [mount, ...SERVE_MOUNTS], health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await mount.close(100); await front.close(100); });
  let seq = 0;
  const frameText = (frame: Frame) => `event: messages\ndata: ${JSON.stringify({ mode: "messages", runId: "run-1", seq: ++seq, ns: [],
    data: { nodeId: "agent", text: frame.text ?? null, model: null, turn: 1, callId: frame.callId ?? "call-1",
      ...(frame.retracted === undefined ? {} : { retracted: frame.retracted }) } })}\n\n`;
  const info = (post: Posted) => (post.body.entities as Array<Record<string, unknown>> | undefined)?.[0];
  return { posts, state, release, info,
    post: (value: unknown = personal()) => fetch(`http://127.0.0.1:${front.port}/channels/teams/greet`, { method: "POST",
      headers: { "content-type": "application/json", authorization: bearer() }, body: JSON.stringify(value) }),
    async emit(frame: Frame) { const text = frameText(frame); backlog.push(text); for (const s of streams) s.write(text); await nap(); },
    connected: async () => { for (let i = 0; i < 200 && streams.length === 0; i += 1) await nap(20); expect(streams.length).toBeGreaterThan(0); },
    async advance(ms: number) { await vi.advanceTimersByTimeAsync(ms); await nap(); },
    settle: () => mount.settled() };
}

describe("Teams streamed replies", () => {
  it("opens a stream with a typing activity carrying streaminfo streaming sequence 1 and replyToId", async () => {
    const f = await serve(); expect((await f.post()).status).toBe(200);
    await f.connected(); await f.emit({ text: "Plan A " }); await f.advance(1500);
    expect(f.posts).toEqual([{ method: "POST", url: ACTIVITIES, body: { type: "typing", replyToId: "act-1", text: "Plan A",
      entities: [{ type: "streaminfo", streamType: "streaming", streamSequence: 1 }] } }]);
  });

  it("sends the accumulated text with an increasing streamSequence at most once every 1.5 s", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    await f.emit({ text: "costs " }); await f.emit({ text: "less " }); await f.advance(1500);
    await f.advance(1500); // nothing new: no call
    await f.emit({ text: "than plan B " }); await f.advance(1500);
    expect(f.posts.map(post => [post.body.text, f.info(post)?.streamId, f.info(post)?.streamSequence])).toEqual([
      ["Plan A", undefined, 1], ["Plan A costs less", "stream-1", 2], ["Plan A costs less than plan B", "stream-1", 3]]);
  });

  it("closes the stream with a final message activity without streamSequence", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less" }); await f.advance(1500);
    f.release(); await f.settle();
    expect(f.posts.at(-1)).toEqual({ method: "POST", url: ACTIVITIES, body: { type: "message", replyToId: "act-1", text: "Plan A costs less than plan B.",
      entities: [{ type: "streaminfo", streamId: "stream-1", streamType: "final" }] } });
    expect(f.posts.filter(post => post.method === "POST" && post.body.type === "message")).toHaveLength(1);
  });

  it("switches to an activity update when the text no longer extends the stream", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    await f.emit({ retracted: true }); await f.emit({ text: "Plan B " }); await f.advance(1500);
    expect(f.posts.at(-1)).toEqual({ method: "POST", url: ACTIVITIES, body: { type: "message", replyToId: "act-1", text: "Plan B",
      entities: [{ type: "streaminfo", streamId: "stream-1", streamType: "final" }] } });
    await f.emit({ text: "costs less " }); await f.advance(1500);
    expect(f.posts.at(-1)).toMatchObject({ method: "PUT", body: { type: "message", id: "stream-1", text: "Plan B costs less" } });
    f.release(); await f.settle();
    expect(f.posts.at(-1)).toMatchObject({ method: "PUT", body: { id: "stream-1", text: "Plan A costs less than plan B." } });
  });

  it("falls back from a refused final to an activity update and then to fresh sends", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    f.state.refuseFinal = true; f.release(); await f.settle();
    expect(f.posts.slice(1).map(post => [post.method, post.body.type, post.body.text])).toEqual([
      ["POST", "message", "Plan A costs less than plan B."], ["PUT", "message", "Plan A costs less than plan B."]]);

    const g = await serve(); await g.post(); await g.connected();
    await g.emit({ text: "Plan A " }); await g.advance(1500);
    g.state.refuseAll = true; g.state.refusePut = true; g.release(); await g.settle();
    const fresh = { method: "POST", url: ACTIVITIES + "/act-1", body: { type: "message", text: "Plan A costs less than plan B.", replyToId: "act-1" } };
    // The stream that could not take the answer stays until the fresh message is sent; this stand-in does not serve a delete, so the
    // stream is then closed with the text it shows.
    expect(g.posts.filter(post => post.method === "POST" && post.body.type === "message" && g.info(post) === undefined && post.body.text === fresh.body.text)).toEqual([fresh]);
    const freshAt = g.posts.findIndex(post => post.body.text === fresh.body.text && g.info(post) === undefined && post.method === "POST");
    expect(g.posts.slice(freshAt + 1).map(post => [post.method, post.body.text])).toEqual([["POST", "Plan A"], ["PUT", "Plan A"]]);
  });

  it("keeps one open stream per conversation", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1500);
    await f.post(personal("act-2")); await nap(200);
    await f.emit({ text: " costs less" }); await f.advance(1500);
    const opens = f.posts.filter(post => f.info(post)?.streamType === "streaming" && f.info(post)?.streamId === undefined);
    expect(opens).toHaveLength(1);
    f.release(); await f.settle();
  });
});
