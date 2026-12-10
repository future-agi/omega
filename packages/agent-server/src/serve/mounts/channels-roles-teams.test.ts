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
import { CHANNEL_RUN_TEXT } from "./channel-send.js";
import { createTeamsChannelMount } from "./channels-teams.js";
import type { ServeMount } from "./types.js";

// Fixtures copied from channels-teams-fixes.test.ts: a fake Studio with a run stream that emits `messages` frames (with the
// LangGraph `message` the Studio producer adds) and a join held for release, plus a stand-in Bot Framework behind the mount's
// fetch option. The preview interval is driven by faked timers and Date.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
// Real timers for the fixture's own I/O waits: the mount's timers are faked.
const realSetTimeout = globalThis.setTimeout;
const nap = (ms = 60) => new Promise<void>(resolve => realSetTimeout(resolve, ms));
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SERVICE = "https://smba.trafficmanager.net/teams/";
const config = { indicators: false, deploymentId: "fixture-deployment", entryId: "greet", appId: "fixture-app", tenantId: "tenant-fixture",
  allowedTenants: ["tenant-fixture"], allowedUsers: ["aad-one"], appPasswordRef: { env: "FIXTURE_TEAMS_APP_PASSWORD" } };
function bearer() {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture-key" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: "https://api.botframework.com", aud: "fixture-app",
    exp: Math.floor(Date.now() / 1000) + 3600, nbf: Math.floor(Date.now() / 1000) - 10 })).toString("base64url");
  return `Bearer ${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), pair.privateKey).toString("base64url")}`;
}
const personal = { type: "message", id: "act-1", channelId: "msteams", serviceUrl: SERVICE,
  conversation: { id: "a:fixture", conversationType: "personal", tenantId: "tenant-fixture" }, channelData: { tenant: { id: "tenant-fixture" } },
  from: { id: "teams-one", aadObjectId: "aad-one" }, recipient: { id: "28:fixture-app" }, text: "Compare plan A and plan B" };
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Frame = { text?: string | null; callId?: string; nodeId?: string; turn?: number; message?: Record<string, unknown> };
type Posted = { method: string; url: string; body: Record<string, unknown> };
async function serve() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const token = secret(), upstreamToken = secret(), password = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [];
  const runs: Array<{ id: string; entryId: string; threadId: string; status: string; output: unknown }> = [];
  const held: Array<() => void> = [], streams: ServerResponse[] = [], backlog: string[] = [];
  const posts: Posted[] = [];
  const state = { hold: true, output: "Plan A costs less than plan B." as string, status: "succeeded" };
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
        if (runs[0]) return reply(runs[0], 202);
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
    posts.push({ method, url: href, body });
    if (method === "DELETE") return new Response(null, { status: 200 });
    const info = (body.entities as Array<Record<string, unknown>> | undefined)?.[0];
    if ((info?.streamType === "streaming" || info?.streamType === "informative") && info.streamId === undefined) return Response.json({ id: "stream-1" }, { status: 201 });
    if (info?.streamType === "streaming") return Response.json({}, { status: 202 });
    return Response.json({ id: method === "PUT" ? String(body.id) : "reply-one" });
  };
  const mount = createTeamsChannelMount(config, { env: { FIXTURE_TEAMS_APP_PASSWORD: password },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => false, fetch: transport, inbox: new ChannelInbox() }) as Mount;
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: boundAuth,
    mounts: [{ name: "teams-roles", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS], health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.hold = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await front.close(100); await mount.close(100); });
  let seq = 0;
  const frameText = (frame: Frame) => `event: messages\ndata: ${JSON.stringify({ mode: "messages", runId: "run-1", seq: ++seq, ns: [],
    data: { nodeId: frame.nodeId ?? "agent", text: frame.text ?? null, model: null, turn: frame.turn ?? 1, callId: frame.callId ?? "call-1",
      ...(frame.message === undefined ? {} : { message: frame.message, metadata: { langgraph_node: frame.nodeId ?? "agent", langgraph_step: frame.turn ?? 1 } }) } })}\n\n`;
  const info = (post: Posted) => (post.body.entities as Array<Record<string, unknown>> | undefined)?.[0];
  return { posts, state, release, info,
    post: () => fetch(`http://127.0.0.1:${front.port}/channels/teams/greet`, { method: "POST",
      headers: { "content-type": "application/json", authorization: bearer() }, body: JSON.stringify(personal) }),
    async emit(frame: Frame) { const text = frameText(frame); backlog.push(text); for (const s of streams) s.write(text); await nap(); },
    // Time stays put while the run connects: only timers that are due fire.
    connected: async () => { for (let i = 0; i < 200 && streams.length === 0; i += 1) { await vi.advanceTimersByTimeAsync(0); await nap(20); } expect(streams.length).toBeGreaterThan(0); },
    async advance(ms: number) { await vi.advanceTimersByTimeAsync(ms); await nap(); },
    settle: () => mount.settled() };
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

describe("Teams previews and message roles", () => {
  it("tool, human and tool error frames leave the preview as it was, and an AI chunk then changes it", async () => {
    const f = await serve(); await f.post(); await f.connected();
    await f.emit(ai("ai-msg-1", "Plan A costs less.")); await f.advance(2000);
    const previews = () => f.posts.filter(post => f.info(post)?.streamType === "streaming");
    expect(previews().map(post => post.body.text)).toEqual(["Plan A costs less."]);
    const before = f.posts.length;
    await f.emit(tool); await f.advance(2000);
    await f.emit(human); await f.advance(2000);
    await f.emit(toolError); await f.advance(2000);
    expect(f.posts.length).toBe(before);
    for (const other of OTHER_TEXTS) expect(JSON.stringify(f.posts)).not.toContain(other);
    await f.emit(ai("ai-msg-2", "Plan B adds support.")); await f.advance(2000);
    expect(previews().map(post => post.body.text)).toEqual(["Plan A costs less.", "Plan A costs less.\n\nPlan B adds support."]);
    f.release(); await f.settle();
  });

  it("a failed run whose frames include tool output ends with the AI text and the fixed sentence, and no call carries the tool output", async () => {
    const f = await serve(); f.state.status = "failed"; await f.post(); await f.connected();
    await f.emit(ai("ai-msg-1", "Plan A costs less.")); await f.advance(2000);
    await f.emit(tool); await f.advance(2000);
    await f.emit(toolError); await f.advance(2000);
    await f.emit(ai("ai-msg-2", "Plan B adds support.")); await f.advance(2000);
    f.release(); await f.settle();
    for (const post of f.posts) for (const other of OTHER_TEXTS) expect(JSON.stringify(post.body)).not.toContain(other);
    const finals = f.posts.filter(post => f.info(post)?.streamType === "final");
    expect(finals.map(post => post.body.text)).toEqual([`Plan A costs less.\n\nPlan B adds support.\n\nStopped: ${CHANNEL_RUN_TEXT.failed}`]);
  });
});
