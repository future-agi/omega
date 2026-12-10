import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { bindThreadResourceAuth } from "../auth/thread-resources.js";
import { SERVE_MOUNTS } from "./index.js";
import { ChannelInbox } from "./channel-inbox.js";
import type { ServeMount } from "./types.js";

// Fixtures: a fake Studio with a run stream that emits `messages` frames and a join held until released, plus a stand-in Bot
// Framework behind the mount's fetch option. Every timer and Date are faked: a call is stamped with the fake time `at` (ms since the inbound).
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
// Real timers for the fixture's own I/O waits: the mount's timers are faked, so a test moves time only with `advance`.
const realSetTimeout = globalThis.setTimeout;
let epoch = Date.now() + 1_000_000_000;
const nap = (ms = 60) => new Promise<void>(resolve => realSetTimeout(resolve, ms));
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
type Posted = { method: string; url: string; body: Record<string, unknown>; at: number };
async function serve(options: { channel?: Record<string, unknown> } = {}) {
  vi.useFakeTimers({ now: (epoch += 1_000_000), toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] }); // each test's clock starts after the last (the per-chat bucket keeps its own time)
  const origin = Date.now();
  const createMount = await factory();
  const token = secret(), upstreamToken = secret(), password = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [];
  const posts: Posted[] = [];
  const state = { hold: true, output: "Plan A costs less than plan B." as string, status: "succeeded", refuseFinal: false, refuseAll: false, refusePut: false,
    refuseUpdates: false, refuseTypingOnce: false, refuseDelete: false, throttleUpdates: 0, throttlePuts: 0, throttleFinal: 0, retryAfter: "2" };
  const boundAuth = bindThreadResourceAuth({}, { threads: {
    get: (id: string) => threads.find(thread => thread.id === id), linkOf: (id: string) => runs.find(run => run.id === id) } } as unknown as StudioDevStore)!;
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) : {};
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") { const wanted = url.searchParams.get("metadata"); const found = wanted === null ? [] : threads.filter(t => JSON.stringify(t.metadata) === wanted);
        return reply({ threads: found, total: found.length, nextOffset: null }); }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: body.entryId, metadata: body.metadata }; threads.push(thread); return reply(thread, 201);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        if (runs[0]) return reply(runs[0], 202); // idempotent start after a restart
        const run = { id: `run-${runs.length + 1}`, entryId: threads.find(t => t.id === start[1])!.entryId, threadId: start[1]!, status: "running", output: null };
        runs.push(run); return reply(run, 202);
      }
      if (url.pathname === "/studio/v1/interrupts") return reply({ interrupts: [], pending: 0, lastEventId: null });
      const getRun = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
      if (getRun && method === "GET") return reply(runs.find(r => r.id === getRun[1]) ?? { error: { code: "not_found", message: "x" } }, runs.length ? 200 : 404);
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(r => r.id === join[1]);
        const answer = () => { try { reply({ ...run, status: state.status, output: state.status === "succeeded" ? state.output : null }); } catch { /* connection gone */ } };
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
    const body = (init?.body === undefined ? {} : JSON.parse(String(init.body))) as Record<string, unknown>, method = init?.method ?? "GET";
    posts.push({ method, url: href, body, at: Date.now() - origin });
    if (method === "DELETE") return state.refuseDelete ? Response.json({ error: "refused" }, { status: 403 }) : new Response(null, { status: 200 });
    const info = (body.entities as Array<Record<string, unknown>> | undefined)?.[0];
    if (state.throttlePuts > 0 && method === "PUT") { state.throttlePuts -= 1; return Response.json({ error: "slow down" }, { status: 429, headers: { "retry-after": "2" } }); }
    if (state.throttleUpdates > 0 && info?.streamType === "streaming" && info.streamId !== undefined) { state.throttleUpdates -= 1; return Response.json({ error: "slow down" }, { status: 429, headers: { "retry-after": state.retryAfter } }); }
    if (state.throttleFinal > 0 && info?.streamType === "final") { state.throttleFinal -= 1; return Response.json({ error: "slow down" }, { status: 429, headers: { "retry-after": "1" } }); }
    if (state.refusePut && method === "PUT") return Response.json({ error: "refused" }, { status: 400 });
    if (state.refuseAll && method === "POST" && info !== undefined) return Response.json({ error: "refused" }, { status: 400 });
    if (state.refuseFinal && info?.streamType === "final") return Response.json({ error: "refused" }, { status: 400 });
    if (state.refuseUpdates && info?.streamType === "streaming" && info.streamId !== undefined) return Response.json({ error: "refused" }, { status: 403 });
    if (state.refuseTypingOnce && body.type === "typing" && info === undefined) { state.refuseTypingOnce = false; return Response.json({ error: "refused" }, { status: 403 }); }
    if ((info?.streamType === "streaming" || info?.streamType === "informative") && info.streamId === undefined) return Response.json({ id: "stream-1" }, { status: 201 });
    if (info?.streamType === "streaming") return Response.json({}, { status: 202 });
    return Response.json({ id: method === "PUT" ? String(body.id) : "reply-one" });
  };
  const make = () => createMount(config(options.channel), { env: { FIXTURE_TEAMS_APP_PASSWORD: password },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => false, fetch: transport, inbox: new ChannelInbox() });
  const mount = make();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: boundAuth,
    mounts: [{ name: "teams-fixes", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS], health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await front.close(100); await mount.close(100); });
  let seq = 0;
  const frameText = (frame: Frame) => `event: messages\ndata: ${JSON.stringify({ mode: "messages", runId: "run-1", seq: ++seq, ns: [],
    data: { nodeId: "agent", text: frame.text ?? null, model: null, turn: 1, callId: frame.callId ?? "call-1",
      ...(frame.retracted === undefined ? {} : { retracted: frame.retracted }) } })}\n\n`;
  const info = (post: Posted) => (post.body.entities as Array<Record<string, unknown>> | undefined)?.[0];
  return { posts, state, release, info, clock: () => Date.now() - origin,
    post: (value: unknown = personal()) => fetch(`http://127.0.0.1:${front.port}/channels/teams/greet`, { method: "POST",
      headers: { "content-type": "application/json", authorization: bearer() }, body: JSON.stringify(value) }),
    async emit(frame: Frame) { const text = frameText(frame); backlog.push(text); for (const s of streams) s.write(text); await nap(); },
    // Time stays put while the run connects: only timers due now fire (the mount waits on a few zero-delay timers).
    connected: async () => { for (let i = 0; i < 200 && streams.length === 0; i += 1) { await vi.advanceTimersByTimeAsync(0); await nap(20); } expect(streams.length).toBeGreaterThan(0); },
    async advance(ms: number) { await vi.advanceTimersByTimeAsync(ms); await nap(); },
    settle: () => mount.settled() };
}



// Round 8 (decisions D2 and D3 for Teams): a throttle is resumed at Retry-After plus at most 150 ms, first words appear by Retry-After
// plus one cadence (1.5 s) when the stream is refused or throttled, and the typing cue is renewed while the run works and never after the final.
const live = { indicators: true };
type Fixture = Awaited<ReturnType<typeof serve>>;
const cues = (f: Fixture) => f.posts.filter(post => post.body.type === "typing" && f.info(post) === undefined);
const updates = (f: Fixture) => f.posts.filter(post => f.info(post)?.streamType === "streaming" && f.info(post)?.streamId !== undefined);
const finals = (f: Fixture) => f.posts.filter(post => f.info(post)?.streamType === "final");
/** A call that carries the reply's text to the conversation: a stream update, the closing final activity, an edit, or a message. */
const textCalls = (f: Fixture) => f.posts.filter(post => post.body.type !== "typing" || f.info(post)?.streamType === "streaming")
  .filter(post => typeof post.body.text === "string" && post.body.text.startsWith("Plan A") && post.method !== "DELETE");
const accepted = (f: Fixture) => textCalls(f).filter(post => f.info(post)?.streamId === undefined || f.info(post)?.streamType === "final");
async function finish(f: Fixture, stepMs = 1_000, steps = 12) {
  f.release(); let done = false; const settled = f.settle().then(() => { done = true; });
  for (let i = 0; i < steps && !done; i += 1) await f.advance(stepMs);
  await settled;
}

describe("Teams round 8 pacing", () => {
  it("r8: a throttled stream update resumes within 150 ms of Retry-After", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1_500); // the first words are shown at the first cadence
    expect(updates(f).map(post => post.at)).toEqual([1_500]);
    f.state.throttleUpdates = 1; f.state.retryAfter = "1";
    await f.emit({ text: "costs " }); await f.advance(1_500); // the update at 3.0 s is throttled with Retry-After 1
    expect(updates(f).map(post => post.at)).toEqual([1_500, 3_000]);
    await f.emit({ text: "less " }); await f.advance(2_500);
    const next = textCalls(f).find(post => post.at > 3_000);
    expect(next, "a text call after the throttle").toBeDefined();
    expect(next!.at - 3_000).toBeGreaterThanOrEqual(1_000);
    expect(next!.at - 3_000, "the retry waits Retry-After plus at most 150 ms, not the next 1.5 s tick").toBeLessThanOrEqual(1_150);
    expect(next!.body.text).toBe("Plan A costs less");
    await finish(f);
  });

  it("r8: first words appear by Retry-After + 1.5 s when the first stream update is throttled and every later stream update stays throttled", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    f.state.throttleUpdates = 1_000_000; f.state.retryAfter = "1";
    await f.emit({ text: "Plan A costs less " });
    await f.advance(1_500); // the first update, throttled
    const throttledAt = updates(f)[0]!.at; expect(throttledAt).toBe(1_500);
    await f.advance(1_000 + 1_500 + 100);
    const shown = accepted(f).filter(post => post.at >= throttledAt);
    expect(shown.length, "an accepted call with the first words (PUT edit or closing final) within Retry-After + 1.5 s").toBeGreaterThanOrEqual(1);
    expect(shown[0]!.at - throttledAt).toBeLessThanOrEqual(1_000 + 1_500);
    expect(shown[0]!.body.text).toBe("Plan A costs less");
    await finish(f);
  });

  it("r8: first words appear by Retry-After + 1.5 s when the stream is refused", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    f.state.refuseUpdates = true;
    await f.emit({ text: "Plan A costs less " });
    await f.advance(1_500 + 100);
    expect(updates(f).map(post => post.at)).toEqual([1_500]); // the first update is refused (403)
    const shown = accepted(f);
    expect(shown.length, "the edited-message path shows the first words").toBeGreaterThanOrEqual(1);
    expect(shown[0]!.at - updates(f)[0]!.at).toBeLessThanOrEqual(100);
    expect(shown[0]!.body.text).toBe("Plan A costs less");
    await finish(f);
  });

  it("r8: no typing activity is sent after the final activity", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1_500); await f.advance(3_000); // one quiet stretch with a typing cue (at 4.0 s)
    await finish(f);
    expect(finals(f).length).toBeGreaterThanOrEqual(1);
    const last = f.posts.indexOf(finals(f).at(-1)!);
    await f.advance(4_000);
    expect(f.posts.slice(last + 1).filter(post => post.body.type === "typing" && f.info(post) === undefined)).toEqual([]);
    expect(cues(f).length).toBeGreaterThanOrEqual(1); // the cue did run before the final
  });

  it("r8: typing is renewed at most 2.5 s apart while the run is quiet", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    for (let i = 0; i < 7; i += 1) await f.advance(1_000); // no model text for 7 s
    const at = cues(f).map(post => post.at);
    expect(at.length).toBeGreaterThanOrEqual(2);
    at.forEach((time, i) => { if (i > 0) expect(time - at[i - 1]!).toBeLessThanOrEqual(2_500 + 100); });
    expect(at.at(-1)!).toBeGreaterThanOrEqual(7_000 - 2_600); // and the cue is still alive at the end of the quiet stretch
    await finish(f);
  });
});
