import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { runControlRecord, type RunControlAction, type RunControlRecord } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { SERVE_MOUNTS } from "./index.js";
import { ChannelInbox } from "./channel-inbox.js";
import { CHANNEL_RUN_TEXT } from "./channel-send.js";
import type { ChannelRunControlSource, ChannelStopState } from "./channel-run-control.js";
import { createTeamsChannelMount } from "./channels-teams.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const secret = () => randomBytes(32).toString("hex");
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SERVICE = "https://smba.trafficmanager.net/teams/";
function bearer() {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture-key" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: "https://api.botframework.com", aud: "fixture-app",
    exp: Math.floor(Date.now() / 1000) + 3600, nbf: Math.floor(Date.now() / 1000) - 10 })).toString("base64url");
  return `Bearer ${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), pair.privateKey).toString("base64url")}`;
}
const activity = (id: string, conversation = "conversation-one") => ({ type: "message", id, channelId: "msteams", serviceUrl: SERVICE,
  conversation: { id: conversation, conversationType: "channel", tenantId: "tenant-fixture" }, replyToId: "root-one",
  channelData: { tenant: { id: "tenant-fixture" } }, from: { id: "teams-one", aadObjectId: "aad-one" }, recipient: { id: "28:fixture-app" }, text: "<at>bot</at> Ada" });
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
function fakeControl() {
  const listeners = new Set<(record: RunControlRecord) => void>();
  const box = { stopped: null as ChannelStopState | null, last: undefined as RunControlRecord | undefined, at: 0 };
  const source: ChannelRunControlSource = { onControl: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    lastControl: () => box.last, state: () => ({ stopped: box.stopped }) };
  const emit = (action: RunControlAction, display = "ops", affected?: string[]) => {
    const at = new Date(Date.UTC(2026, 10, 29, 12, 0, box.at++)).toISOString();
    box.last = runControlRecord({ scope: "deployment", target: "fixture-deployment", action, at, actor: { kind: "operator", display },
      result: { status: "applied", ...(affected === undefined ? {} : { affected: affected.map(runId => ({ runId, from: "running", to: "cancelled" })) }) } });
    box.stopped = action === "resume" ? null : { at, by: "token", cancelInFlight: action === "emergency_stop" };
    for (const listener of [...listeners]) listener(box.last);
  };
  return { source, emit };
}

async function serve() {
  const upstreamToken = secret(), password = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [], runs: Array<{ id: string; entryId: string; threadId: string }> = [];
  const held = new Map<string, () => void>(), posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const state = { hold: false, joined: {} as Record<string, unknown> };
  const control = fakeControl();
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET", body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}") as Record<string, unknown>;
        const matches = threads.filter(thread => Object.entries(metadata).every(([key, value]) => thread.metadata[key] === value));
        return reply({ threads: matches, total: matches.length, nextOffset: null });
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: String(body.entryId), metadata: body.metadata as Record<string, unknown> };
        threads.push(thread); return reply(thread, 201);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") { const run = { id: `run-${runs.length + 1}`, entryId: "greet", threadId: start[1]!, status: "running", output: null }; runs.push(run); return reply(run, 202); }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(item => item.id === join[1])!;
        const answer = () => { try { reply({ ...run, status: "succeeded", output: "Hello, Ada", ...state.joined }); } catch { /* gone */ } };
        if (state.hold) held.set(run.id, answer); else answer(); return;
      }
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") return reply({ interrupts: [], pending: 0, lastEventId: null });
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const transport: typeof fetch = async (url, init) => {
    if (String(url) === "https://login.botframework.com/v1/.well-known/openidconfiguration") return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (String(url) === "https://login.botframework.com/v1/.well-known/keys") return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "fixture-key" }] });
    if (String(url).startsWith("https://login.microsoftonline.com/")) return Response.json({ access_token: secret(), expires_in: 3600 });
    if (String(url).startsWith(`${SERVICE}v3/`)) { posts.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> }); return Response.json({ id: `reply-${posts.length}` }); }
    throw new Error("Unexpected fixture request");
  };
  const mount = createTeamsChannelMount({ indicators: false, streaming: false, deploymentId: "fixture-deployment", entryId: "greet", appId: "fixture-app", tenantId: "tenant-fixture",
    allowedTenants: ["tenant-fixture"], allowedUsers: ["aad-one"], appPasswordRef: { env: "FIXTURE_TEAMS_APP_PASSWORD" } }, {
    env: { FIXTURE_TEAMS_APP_PASSWORD: password }, auth: {}, fetch: transport, inbox: new ChannelInbox(),
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, draining: () => false, stopped: () => control.source.state!().stopped !== null, control: control.source });
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(secret()).digest("hex")}`,
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, studioPage: false, auth: {}, origins: new ServeOriginPolicy(["https://allowed.example"]),
    draining: () => false, mounts: [mount, ...SERVE_MOUNTS], health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  cleanups.push(async () => { state.hold = false; for (const answer of held.values()) answer(); await mount.close(100); await front.close(100); });
  const post = async (value: unknown) => {
    const response = await fetch(`http://127.0.0.1:${front.port}/channels/teams/greet`, { method: "POST", headers: { "content-type": "application/json", authorization: bearer() }, body: JSON.stringify(value) });
    return { status: response.status, body: await response.json() as unknown };
  };
  const texts = () => posts.map(item => item.body.text);
  return { posts, runs, held, state, control, post, texts, settle: () => mount.settled(), release: (runId: string) => { held.get(runId)?.(); held.delete(runId); } };
}

describe("Teams run control (omega serve)", () => {
  it("a stop posts once in a conversation with a running reply, and the resume posts once", async () => {
    const f = await serve(); f.state.hold = true;
    expect(await f.post(activity("activity-1"))).toEqual({ status: 200, body: { ok: true } });
    await vi.waitFor(() => expect(f.held.has("run-1")).toBe(true));
    f.control.emit("stop");
    await vi.waitFor(() => expect(f.texts()).toEqual(["Stopped by ops."]));
    expect(f.posts[0]!.url.startsWith(`${SERVICE}v3/conversations/conversation-one/activities`)).toBe(true);
    f.control.emit("resume");
    await vi.waitFor(() => expect(f.texts()).toEqual(["Stopped by ops.", "Resumed by ops."]));
    f.release("run-1"); await f.settle();
    expect(f.texts()).toEqual(["Stopped by ops.", "Resumed by ops.", "Hello, Ada"]);
  });

  it("a message while stopped is held with one reply per conversation and 200, and runs once after the resume", async () => {
    const f = await serve();
    f.control.emit("stop", "Ana");
    expect(await f.post(activity("activity-1"))).toEqual({ status: 200, body: { ok: true } });
    expect(await f.post(activity("activity-2"))).toEqual({ status: 200, body: { ok: true } });
    await f.settle();
    expect(f.texts()).toEqual(["This agent is stopped by Ana. It will answer after it is resumed."]);
    expect(f.runs).toEqual([]);
    f.control.emit("resume", "Ana");
    await vi.waitFor(() => expect(f.texts().filter(text => text === "Hello, Ada")).toHaveLength(2), { timeout: 10_000 });
    expect(f.texts().slice(0, 2)).toEqual(["This agent is stopped by Ana. It will answer after it is resumed.", "Resumed by Ana."]);
  });

  it("an emergency stop posts the emergency text where it cancelled the reply, and the cancelled reply names the actor", async () => {
    const f = await serve(); f.state.hold = true;
    await f.post(activity("activity-1"));
    await vi.waitFor(() => expect(f.held.has("run-1")).toBe(true));
    f.control.emit("emergency_stop", "ops", ["run-1"]);
    await vi.waitFor(() => expect(f.texts()).toEqual(["Stopped by ops; the running reply was cancelled."]));
    f.state.joined = { status: "cancelled", output: null, control: { action: "stop", actor: { kind: "operator", display: "ops" }, at: "2026-11-29T12:00:00.000Z" } };
    f.release("run-1"); await f.settle();
    expect(f.texts()).toEqual(["Stopped by ops; the running reply was cancelled.", "Stopped by ops before it finished. Send your message again to run it."]);
  });

  it("a cancelled run without control keeps the standard reply", async () => {
    const f = await serve(); f.state.joined = { status: "cancelled", output: null };
    await f.post(activity("activity-1")); await f.settle();
    expect(f.texts()).toEqual([CHANNEL_RUN_TEXT.cancelled]);
  });
});
