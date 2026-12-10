import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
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
import { CHANNEL_RUN_TEXT } from "./channel-send.js";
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
const INCOMPLETE_EMPTY = "This answer stopped before it was finished. Send your message again to retry.";
const NO_ANSWER_EMPTY = "No answer was written this time. Send your message again to retry.";
const marked = (shown: string, line: string) => `${shown}\n\n— ${line}`;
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
async function serve(options: { channel?: Record<string, unknown>; durable?: boolean } = {}) {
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
  const store = options.durable ? await StudioDevStore.open({ location: path.join(await (async () => {
    const root = fileURLToPath(new URL("../../../../../.omega/channel-stream-fixture/", import.meta.url)); await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, "fixes-")); cleanups.push(() => rm(dir, { recursive: true, force: true })); return dir; })(), "inbox.sqlite") }) : undefined;
  if (store) cleanups.push(async () => { store.close(); });
  const make = () => createMount(config(options.channel), { env: { FIXTURE_TEAMS_APP_PASSWORD: password },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => false, fetch: transport, inbox: store ? new ChannelInbox({ store }) : new ChannelInbox() });
  let mount = make();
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
    settle: () => mount.settled(),
    restart: async () => { const closed = mount.close(0); await vi.advanceTimersByTimeAsync(50); await closed; mount = make(); } };
}


// A reply's pacing: the stream is updated every 1.5 s one call after the other, a cue keeps the screen changing at least every 2.5 s,
// a refused stream becomes one message edited in place, and a throttle is waited out (30 s) while the cue goes on.
const live = { indicators: true };
const cues = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.body.type === "typing" && f.info(post) === undefined);
const updates = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => f.info(post)?.streamType === "streaming" && f.info(post)?.streamId !== undefined);
const finals = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => f.info(post)?.streamType === "final");
const messages = (f: Awaited<ReturnType<typeof serve>>) => f.posts.filter(post => post.method === "POST" && post.body.type === "message" && f.info(post) === undefined);
const WORKING = "Working…";
/** Ends the run and moves the fake clock until the reply is delivered (a throttled final waits on a timer). */
async function finish(f: Awaited<ReturnType<typeof serve>>, stepMs = 1_000, steps = 12) {
  f.release(); let done = false; const settled = f.settle().then(() => { done = true; });
  for (let i = 0; i < steps && !done; i += 1) await f.advance(stepMs);
  await settled;
}

describe("Teams reply pacing", () => {
  it("shows an informative update at once, before any content, then typing every 2.5 s while nothing else changes", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    expect(f.posts[0]).toMatchObject({ at: 0, body: { type: "typing", text: WORKING, entities: [{ type: "streaminfo", streamType: "informative", streamSequence: 1 }] } });
    await f.advance(2_500); await f.advance(2_500); await f.advance(2_500);
    expect(cues(f).map(post => post.at)).toEqual([2_500, 5_000, 7_500]);
    expect(f.posts.filter(post => post.body.type === "message")).toEqual([]); // no progress line and no fragment
    await finish(f);
    // The reply closes the stream the informative update opened: one message, no gap.
    expect(finals(f).map(post => [f.info(post)?.streamId, post.body.text])).toEqual([["stream-1", "Plan A costs less than plan B."]]);
    const sent = f.posts.length; await f.advance(10_000);
    expect(f.posts).toHaveLength(sent); // the cue ends with the run
  });

  it("updates the stream the informative update opened every 1.5 s with whole words and the newest text, and sends no typing while updates flow", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less and Plan B pays f" }); await f.advance(1_500);
    await f.emit({ text: "or support " }); await f.advance(1_000);
    expect(updates(f)).toHaveLength(1);
    await f.advance(500); await f.advance(1_500); await f.advance(1_000);
    expect(updates(f).map(post => [post.at, f.info(post)?.streamId, f.info(post)?.streamSequence, post.body.text])).toEqual([
      [1_500, "stream-1", 2, "Plan A costs less and Plan B pays"], [3_000, "stream-1", 3, "Plan A costs less and Plan B pays for support"]]);
    expect(cues(f).filter(post => post.at < 5_500)).toEqual([]); // each accepted update is a visible change: nothing is quiet for 2.5 s; the cue follows the last one
    await finish(f);
  });

  it("waits out a throttled update (Retry-After 2) with typing meanwhile and then sends the newest text", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1_500);
    f.state.throttleUpdates = 1;
    await f.emit({ text: "costs " }); await f.advance(1_500); // the update at 3.0 s is throttled
    await f.emit({ text: "less " }); await f.advance(3_000);
    const sent = updates(f);
    expect(sent.map(post => post.at)[1]).toBe(3_000);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.at).toBeLessThanOrEqual(3_000 + 2_200 + 1_500); // Retry-After plus jitter plus one cadence
    expect(sent[2]!.body.text).toBe("Plan A costs less"); // the retry carries the newest text
    expect(cues(f).filter(post => post.at > 3_000 && post.at < sent[2]!.at).length).toBeGreaterThanOrEqual(1);
    await finish(f);
  });

  it("waits out a throttled first update once, then shows the first words by Retry-After + 1.5 s when every update is throttled, never counts it as a refusal and keeps the cue going", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    f.state.throttleUpdates = 1_000_000; f.state.retryAfter = "1";
    await f.emit({ text: "Plan A " }); await f.advance(1_500);
    for (let i = 0; i < 20; i += 1) await f.advance(1_000);
    const tries = updates(f);
    // The first update is throttled; it is repeated at Retry-After (within 150 ms), throttled again, and the first words then close the stream.
    expect(tries.map(post => post.at).slice(0, 2).map((at, i, all) => i === 0 ? at : at - all[0]!)).toEqual([1_500, expect.any(Number)]);
    expect(tries[1]!.at - tries[0]!.at).toBeGreaterThanOrEqual(1_000); expect(tries[1]!.at - tries[0]!.at).toBeLessThanOrEqual(1_150);
    const closing = finals(f)[0]!;
    expect([f.info(closing)?.streamId, closing.body.text]).toEqual(["stream-1", "Plan A"]);
    expect(closing.at - tries[0]!.at).toBeLessThanOrEqual(1_000 + 1_500);
    const quiet = cues(f).map(post => post.at);
    expect(quiet.length).toBeGreaterThanOrEqual(7);
    quiet.forEach((at, i) => { if (i > 0) expect(at - quiet[i - 1]!).toBeLessThanOrEqual(2_600); }); // a throttled call is no change: the cue refreshes every 2.5 s
    expect(f.posts.filter(post => post.method === "DELETE")).toEqual([]);
    await finish(f);
    expect(messages(f)).toEqual([]);
  });

  it("retries a throttled final up to five times and keeps closing the stream", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1_500);
    f.state.throttleFinal = 5;
    await finish(f, 500, 30);
    expect(finals(f)).toHaveLength(6);
    expect(finals(f).map(post => post.body.text)).toEqual(Array(6).fill("Plan A costs less than plan B."));
    expect(f.posts.filter(post => post.method === "PUT")).toEqual([]);
  });

  it("when the stream is refused edits one message in place every 1.5 s, with typing every 2.5 s, one alert and no progress line", async () => {
    const f = await serve({ channel: live }); f.state.refuseAll = true; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1_500);
    await f.emit({ text: "than plan B " }); await f.advance(1_500);
    expect(messages(f).map(post => [post.at, post.url, post.body.text])).toEqual([[1_500, ACTIVITIES + "/act-1", "Plan A costs less"]]);
    expect(f.posts.filter(post => post.method === "PUT").map(post => [post.at, post.body.text])).toEqual([[3_000, "Plan A costs less than plan B"]]);
    expect(cues(f).length).toBeGreaterThanOrEqual(1); expect(cues(f)[0]!.at).toBeLessThanOrEqual(1_000);
    await finish(f);
    expect(f.posts.filter(post => post.method === "PUT").at(-1)!.body.text).toBe("Plan A costs less than plan B.");
    expect(messages(f)).toHaveLength(1);
    expect(f.posts.filter(post => post.method === "DELETE")).toEqual([]);
    expect(f.posts.some(post => post.body.text === "Writing the answer…")).toBe(false);
  });

  it("when stream updates are refused hands the stream over to one message edited in place at the same cadence", async () => {
    const f = await serve({ channel: live }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1_500);
    f.state.refuseUpdates = true;
    await f.emit({ text: "costs " }); await f.advance(1_500);
    expect(finals(f).map(post => [post.at, f.info(post)?.streamId, post.body.text])).toEqual([[3_000, "stream-1", "Plan A costs"]]);
    await f.emit({ text: "less " }); await f.advance(1_500);
    expect(f.posts.filter(post => post.method === "PUT").map(post => [post.at, post.body.text])).toEqual([[4_500, "Plan A costs less"]]);
    await finish(f);
    expect(f.posts.filter(post => post.method === "PUT").at(-1)!.body.text).toBe("Plan A costs less than plan B.");
    expect(messages(f)).toEqual([]); // the stream's own final activity is the one message
    expect(f.posts.filter(post => post.method === "DELETE")).toEqual([]);
  });

  it("when every edit is refused keeps the draft and the cue, then sends one new final message and deletes the draft after it", async () => {
    const f = await serve({ channel: live }); f.state.refuseAll = true; f.state.refusePut = true; await f.post(); await f.connected();
    await f.emit({ text: "Plan A costs less " }); await f.advance(1_500);
    await f.emit({ text: "than plan B " }); await f.advance(1_500); // the one edit is refused
    await f.emit({ text: "because of the base fee " }); await f.advance(6_000);
    expect(f.posts.filter(post => post.method === "PUT")).toHaveLength(1);
    const quiet = cues(f).filter(post => post.at > 3_000).map(post => post.at);
    expect(quiet.length).toBeGreaterThanOrEqual(2);
    expect(f.posts.filter(post => post.method === "DELETE")).toEqual([]);
    await finish(f);
    expect(f.posts.filter(post => post.method === "PUT")).toHaveLength(2); // one final edit, refused
    expect(messages(f).map(post => post.body.text)).toEqual(["Plan A costs less", "Plan A costs less than plan B."]);
    const deletes = f.posts.filter(post => post.method === "DELETE");
    expect(deletes.map(post => post.url)).toEqual([ACTIVITIES + "/reply-one"]);
    expect(f.posts.indexOf(deletes[0]!)).toBe(f.posts.length - 1);
  });

  it("closes the informative stream with the fixed reply when the run fails before any text, with no second message", async () => {
    const f = await serve({ channel: live }); f.state.status = "failed"; await f.post(); await f.connected();
    await f.advance(1_000); await finish(f);
    expect(finals(f).map(post => [f.info(post)?.streamId, post.body.text])).toEqual([["stream-1", CHANNEL_RUN_TEXT.failed]]);
    expect(messages(f)).toEqual([]);
  });

  it("sends one typing cue when the mount closes and the cue first when the recovered run resumes, before any text call", async () => {
    const f = await serve({ channel: live, durable: true }); await f.post(); await f.connected();
    await f.emit({ text: "Plan A " }); await f.advance(1_500);
    const before = f.posts.length;
    await f.restart(); await nap(300); await f.advance(200);
    const after = f.posts.slice(before);
    expect(after[0]).toMatchObject({ body: { type: "typing" } }); expect(f.info(after[0]!)).toBeUndefined(); // the cue sent at close
    expect(cues(f).filter(post => f.posts.indexOf(post) >= before).length).toBeGreaterThanOrEqual(2); // and the cue first on resume
    const resumed = after.slice(1);
    const firstText = resumed.findIndex(post => post.body.type === "message" || f.info(post)?.streamType === "streaming" || post.method === "PUT");
    expect(firstText === -1 || resumed.slice(0, firstText).some(post => post.body.type === "typing" && f.info(post) === undefined)).toBe(true);
    await finish(f);
    expect(finals(f).map(post => [f.info(post)?.streamId, post.body.text])).toEqual([["stream-1", "Plan A costs less than plan B."]]);
  });
});
