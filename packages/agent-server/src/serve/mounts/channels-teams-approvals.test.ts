import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioDevStore } from "@omega/studio";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { ChannelInbox } from "./channel-inbox.js";
import { createTeamsChannelMount } from "./channels-teams.js";
import { SERVE_MOUNTS } from "./index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SERVICE = "https://smba.trafficmanager.net/teams/";
function bearer() {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture-key" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: "https://api.botframework.com", aud: "fixture-app",
    exp: Math.floor(Date.now() / 1000) + 3600, nbf: Math.floor(Date.now() / 1000) - 10 })).toString("base64url");
  return `Bearer ${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), pair.privateKey).toString("base64url")}`;
}
function activity(extra: Record<string, unknown> = {}) {
  return { type: "message", id: "activity-one", channelId: "msteams", serviceUrl: SERVICE,
    conversation: { id: "conversation-one", conversationType: "channel", tenantId: "tenant-fixture" }, replyToId: "root-one",
    channelData: { tenant: { id: "tenant-fixture" } }, from: { id: "teams-one", aadObjectId: "aad-one" }, recipient: { id: "28:fixture-app" },
    text: "Change it", ...extra };
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
type Call = { path: string; method: string; body: Record<string, unknown>; authorization: string | undefined;
  key: string | undefined; prefer: string | undefined; stamp: string | string[] | undefined; scope: string | string[] | undefined };
type Run = { id: string; threadId: string; entryId: string; status: string; output: unknown };
type Card = { type: string; version: string; body: Array<{ type: string; text: string }>;
  actions?: Array<{ type: string; title: string; verb?: string; data: { action?: string; token: string };
    fallback?: { type: string; title: string; data: { action: string; token: string } } }> };
type ConnectorBody = { type?: string; id?: string; text?: string; replyToId?: string;
  attachments?: Array<{ contentType: string; content: Card }> };
async function serve(options: { approvers?: readonly string[]; auth?: ServeAuthHandlers; inbox?: ChannelInbox } = {}) {
  let inbox = options.inbox;
  const token = secret(), upstreamToken = secret(), password = secret(), accessToken = secret();
  const seen: Call[] = [], posts: Array<{ url: string; method: string; authorization: string | null; body: ConnectorBody }> = [];
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [], runs: Run[] = [];
  const interrupts: StudioInterrupt[] = [], held: Array<() => void> = [];
  const state = { refuse: false, draining: false, stopped: false, holdResolve: false, holdJoin: false, mismatch: "", updateStatus: 200, replyStatus: 200, runStatus: "waiting", label: "Review change", reason: "Confirm the change" };
  const upstream = createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      seen.push({ path: req.url ?? "/", method, body, authorization: req.headers.authorization,
        key: typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined, prefer: req.headers.prefer,
        stamp: req.headers["x-omega-thread-stamp"], scope: req.headers["x-omega-thread-scope"] });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}") as Record<string, unknown>;
        const found = threads.filter(thread => thread.entryId === url.searchParams.get("entry") && thread.metadata.channelKey === metadata.channelKey);
        return reply({ threads: found, total: found.length, nextOffset: null });
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: String(body.entryId), metadata: body.metadata as Record<string, unknown> };
        threads.push(thread); return reply(thread, 201);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run: Run = { id: `run-${runs.length + 1}`, threadId: start[1]!, entryId: String(body.entry), status: state.runStatus, output: null };
        runs.push(run);
        interrupts.push({ id: `interrupt-${runs.length}`, runId: run.id, threadId: run.threadId, entryId: run.entryId,
          workflowId: "fixture-workflow", kind: "approval", nodeId: "review", label: state.label, key: "approval-key",
          checkpointId: "checkpoint-1", reason: state.reason, input: null, answerSchema: null, breakpoint: null,
          decisions: ["approve", "reject"], status: "pending", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
          expiresAt: null, resolution: null });
        return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        const run = runs.find(item => item.id === join[1]);
        const answer = () => reply({ ...run, ...(state.mismatch === "join-entry" ? { entryId: "other" } : {}),
          ...(state.mismatch === "join-thread" ? { threadId: "other" } : {}) });
        if (state.holdJoin && run?.status === "succeeded") held.push(answer); else answer();
        return;
      }
      if (url.pathname === "/studio/v1/interrupts") {
        return reply({ interrupts: interrupts.filter(item => item.runId === url.searchParams.get("runId") && item.status === url.searchParams.get("status"))
          .map(item => ({ ...item, ...(state.mismatch === "interrupt-entry" ? { entryId: "other" } : {}),
            ...(state.mismatch === "interrupt-run" ? { runId: "other" } : {}),
            ...(state.mismatch === "interrupt-thread" ? { threadId: "other" } : {}),
            ...(state.mismatch === "expired" ? { expiresAt: "2000-01-01T00:00:00Z" } : {}) })), pending: interrupts.length, lastEventId: null });
      }
      const resolve = /^\/studio\/v1\/interrupts\/([^/]+)\/resolve$/.exec(url.pathname);
      if (resolve && method === "POST") {
        const item = interrupts.find(value => value.id === resolve[1]);
        if (!item || item.status !== "pending") return reply({ error: { code: "interrupt_already_resolved", message: "Fixture conflict" } }, 409);
        if (state.refuse) return reply({ error: { code: "approval_not_allowed", message: "Fixture approvers refusal" } }, 403);
        const run = runs.find(value => value.id === item.runId)!;
        const answer = () => {
          const resolved = { ...item, status: "resolved" as const };
          interrupts[interrupts.indexOf(item)] = resolved;
          run.status = "succeeded"; run.output = body.decision === "approve" ? "Approved reply" : "Rejected reply";
          reply({ interrupt: { ...resolved, ...(state.mismatch === "resolve-interrupt" ? { runId: "other" } : {}) }, receipt: { id: "receipt-1" },
            run: { ...run, ...(state.mismatch === "resolve-entry" ? { entryId: "other" } : {}) } }, 202);
        };
        if (state.holdResolve) held.push(answer); else answer();
        return;
      }
      return reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  const base = await listen(upstream);
  const transport: typeof fetch = async (url, init) => {
    expect(init?.redirect).toBe("error");
    if (String(url) === "https://login.botframework.com/v1/.well-known/openidconfiguration") return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (String(url) === "https://login.botframework.com/v1/.well-known/keys") return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "fixture-key" }] });
    if (String(url) === "https://login.microsoftonline.com/tenant-fixture/oauth2/v2.0/token") {
      expect(new URLSearchParams(String(init?.body)).get("client_secret")).toBe(password);
      return Response.json({ access_token: accessToken, expires_in: 3600 });
    }
    if (String(url).startsWith(SERVICE + "v3/")) {
      posts.push({ url: String(url), method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)) as ConnectorBody });
      if (posts.at(-1)?.body.text !== undefined && state.replyStatus !== 200) return Response.json({ error: "Fixture reply failure" }, { status: state.replyStatus });
      return init?.method === "PUT" && state.updateStatus !== 200 ? Response.json({ error: "Fixture update failure" }, { status: state.updateStatus })
        : Response.json({ id: `reply-${posts.length}` });
    }
    throw new Error("Unexpected fixture request");
  };
  const createMounts = () => ["greet", "other"].map(entryId => createTeamsChannelMount({ deploymentId: "fixture-deployment", entryId, appId: "fixture-app", tenantId: "tenant-fixture",
    allowedTenants: ["tenant-fixture", "tenant-two"], allowedUsers: ["aad-one", "aad-two"], indicators: false, appPasswordRef: { env: "FIXTURE_TEAMS_APP_PASSWORD" },
    ...(options.approvers === undefined ? {} : { approvers: options.approvers }) }, {
    env: { FIXTURE_TEAMS_APP_PASSWORD: password }, ...(options.auth === undefined ? {} : { auth: options.auth }), fetch: transport,
    ...(inbox === undefined ? {} : { inbox }),
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, draining: () => state.draining,
    stopped: () => state.stopped }));
  let mounts = createMounts();
  const openFront = () => startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: Number(new URL(base).port), token: upstreamToken }, studioPage: false,
    origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => state.draining,
    mounts: [...mounts, ...SERVE_MOUNTS], health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  let front = await openFront(), url = `http://127.0.0.1:${front.port}`;
  const restart = async (nextInbox: ChannelInbox) => {
    await front.close(100); await Promise.all(mounts.map(mount => mount.close(100)));
    inbox = nextInbox; mounts = createMounts(); front = await openFront(); url = `http://127.0.0.1:${front.port}`;
  };
  const release = () => { state.holdResolve = false; state.holdJoin = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await front.close(100); await Promise.all(mounts.map(mount => mount.close(100))); });
  const settle = async () => { await Promise.all(mounts.map(mount => mount.settled())); };
  const post = (body: unknown, entry = "greet", headers: Record<string, string> = {}) => fetch(`${url}/channels/teams/${entry}`, {
    method: "POST", headers: { "content-type": "application/json", authorization: bearer(), ...headers }, body: JSON.stringify(body) });
  const approval = () => posts.find(item => item.method === "POST" && item.body.attachments?.[0]?.content.actions?.length);
  const card = () => approval()?.body.attachments?.[0]?.content;
  const value = (action = "omega_approve") => {
    const data = card()?.actions?.find(button => (button.verb ?? button.data.action) === action)?.data;
    expect(data).toBeDefined(); return { action, token: data!.token };
  };
  const payload = (action = "omega_approve", user = "aad-two", data?: unknown) => activity({ type: "invoke", name: "actionableMessage/executeAction",
    id: "click-one", text: undefined, replyToId: "reply-1", from: { id: `teams-${user}`, aadObjectId: user }, value: data ?? value(action) });
  const execute = (verb = "omega_approve") => ({ ...payload(verb), name: "adaptiveCard/action",
    value: { action: { type: "Action.Execute", verb, data: { token: value(verb).token } } } });
  const start = async () => { expect((await post(activity())).status).toBe(200); await settle(); expect(approval()).toBeDefined(); };
  return { url, token, upstreamToken, password, accessToken, seen, posts, runs, interrupts, state, post, start, settle, release, approval, card, value, payload, execute, restart };
}

const terminalDetails = "private Studio rejection/error details";
async function terminalFixture(decision: "approve" | "reject", status: "failed" | "refused" | "cancelled") {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-teams-approval-terminal-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(async () => { store.close(); });
  const inbox = new ChannelInbox({ store });
  let f!: Awaited<ReturnType<typeof serve>>;
  f = await serve({ inbox, auth: { "*": request => {
    if (request.operationId === "joinRun" && f.interrupts[0]?.status === "resolved") {
      Object.assign(f.runs[0]!, { status, output: terminalDetails, error: { message: terminalDetails } });
      f.interrupts[0] = { ...f.interrupts[0], resolution: { decision, reason: terminalDetails, answer: null,
        actor: "private Studio actor", resolvedAt: "2026-01-01T00:00:01Z", receiptId: "receipt-1" } };
    }
    return { allow: true };
  } } });
  await f.start();
  const installation = createHash("sha256").update(JSON.stringify(["fixture-deployment", "fixture-app", "greet"])).digest("hex");
  const item = inbox.pending("teams", installation)[0]!;
  const output = decision === "reject" ? "Denied; the run did not continue." : "Approved, but I could not finish this request. Send your message again to retry.";
  return { f, inbox, item, output, restart: async () => {
    const next = new ChannelInbox({ store }); await f.restart(next); await f.settle(); return next;
  } };
}

describe("Teams terminal approval outcomes", () => {
  it("recovery uses the latest approval decision rather than an earlier rejection", async () => {
    const { f, inbox, item, output, restart } = await terminalFixture("approve", "failed");
    vi.spyOn(inbox, "recordOutput").mockImplementationOnce(() => { throw new Error("Fixture commit unavailable"); });
    await f.post(f.payload()); await f.settle();
    const latest = f.interrupts[0]!;
    f.interrupts.push({ ...latest, id: "earlier-rejection", resolution: { ...latest.resolution!, decision: "reject",
      resolvedAt: "2026-01-01T00:00:00Z" } });
    const next = await restart();
    expect(next.get(item)).toMatchObject({ state: "delivered", output });
    expect(f.posts.filter(post => post.method === "POST" && post.body.text === output)).toHaveLength(1);
    expect(JSON.stringify(f.posts)).not.toContain(terminalDetails);
  });

  it.each([
    ["reject", "failed"], ["reject", "cancelled"], ["approve", "failed"], ["approve", "cancelled"]
  ] as const)("%s ending %s delivers a sanitized outcome, updates the card and completes admission", async (decision, status) => {
    const { f, inbox, item, output, restart } = await terminalFixture(decision, status);
    expect((await f.post(f.payload(`omega_${decision}`))).status).toBe(200); await f.settle();
    expect(f.posts.filter(post => post.method === "POST" && post.body.text === output)).toHaveLength(1);
    const updates = f.posts.filter(post => post.method === "PUT");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.body.attachments?.[0]?.content.body[0]?.text).toBe(decision === "reject" ? "Denied by aad-two" : "Approved by aad-two");
    expect(updates[0]?.body.attachments?.[0]?.content.actions ?? []).toEqual([]);
    expect(inbox.get(item)).toMatchObject({ state: "delivered", output });
    expect(JSON.stringify(f.posts)).not.toContain(terminalDetails);
    expect(f.seen.filter(call => call.path.endsWith("/join"))).toHaveLength(2);
    const calls = f.seen.length, posts = f.posts.length;
    const next = await restart(); await f.post(activity()); await f.settle();
    expect(next.get(item)).toMatchObject({ state: "delivered", output });
    expect(f.seen).toHaveLength(calls); expect(f.posts).toHaveLength(posts); expect(f.runs).toHaveLength(1);
  });

  it.each(["reject", "approve"] as const)("%s persists a failed-send outcome and replays it without Studio", async decision => {
    const { f, inbox, item, output, restart } = await terminalFixture(decision, "failed");
    f.state.replyStatus = 503;
    await f.post(f.payload(`omega_${decision}`)); await f.settle();
    expect(inbox.get(item)).toMatchObject({ state: "admitted", output });
    f.state.replyStatus = 200;
    const calls = f.seen.length, posts = f.posts.length;
    const next = await restart();
    expect(f.seen).toHaveLength(calls);
    expect(f.posts.slice(posts)).toMatchObject([{ method: "POST", body: { text: output } }]);
    expect(next.get(item)).toMatchObject({ state: "delivered", output });
    expect(JSON.stringify(f.posts)).not.toContain(terminalDetails);
  });

  it.each([
    ["reject", "failed"], ["reject", "cancelled"], ["approve", "failed"], ["approve", "cancelled"]
  ] as const)("%s recovers a %s recorded run before any outcome was stored", async (decision, status) => {
    const { f, inbox, item, output, restart } = await terminalFixture(decision, status);
    vi.spyOn(inbox, "recordOutput").mockImplementationOnce(() => { throw new Error("Fixture commit unavailable"); });
    await f.post(f.payload(`omega_${decision}`)); await f.settle();
    expect(inbox.get(item)).toMatchObject({ state: "admitted", runId: "run-1" });
    expect(inbox.get(item)?.output).toBeUndefined();
    const next = await restart();
    expect(next.get(item)).toMatchObject({ state: "delivered", output });
    expect(f.runs).toHaveLength(1);
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
    expect(f.seen.filter(call => call.path.endsWith("/join"))).toHaveLength(3);
    expect(f.posts.filter(post => post.method === "POST" && post.body.text === output)).toHaveLength(1);
    expect(JSON.stringify(f.posts)).not.toContain(terminalDetails);
    const calls = f.seen.length, posts = f.posts.length;
    await restart(); expect(f.seen).toHaveLength(calls); expect(f.posts).toHaveLength(posts);
  });
});

describe("Teams channel approvals", () => {
  it("an interrupted Teams run posts one Adaptive Card with Approve and Reject", async () => {
    const f = await serve(); await f.start();
    expect(f.posts).toHaveLength(1);
    expect(f.approval()).toMatchObject({ url: SERVICE + "v3/conversations/conversation-one/activities/root-one", method: "POST",
      authorization: `Bearer ${f.accessToken}`, body: { type: "message", replyToId: "root-one",
        attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: { type: "AdaptiveCard" } }] } });
    expect(f.card()?.body.some(block => block.text.includes("Confirm the change"))).toBe(true);
    expect(f.card()?.body[0]?.text).toContain("Review change");
    expect(f.card()?.body[0]?.text).toContain("Choices: Approve or Reject\nWho may decide: aad-one, aad-two");
    expect(f.card()?.version).toBe("1.4");
    expect(f.card()?.actions).toEqual([
      { type: "Action.Execute", title: "Approve", verb: "omega_approve", data: { token: expect.any(String) },
        fallback: { type: "Action.Submit", title: "Approve", data: { action: "omega_approve", token: f.value().token } } },
      { type: "Action.Execute", title: "Reject", verb: "omega_reject", data: { token: f.value().token },
        fallback: { type: "Action.Submit", title: "Reject", data: { action: "omega_reject", token: f.value().token } } }
    ]);
    expect(f.value().token).toBe(f.value("omega_reject").token);
    for (const binding of ["run-1", "interrupt-1", "greet", "tenant-fixture", "conversation-one"]) expect(f.value().token).not.toContain(binding);
    await f.post(activity()); await f.settle(); expect(f.posts).toHaveLength(1); expect(f.runs).toHaveLength(1);
  });

  it("an approver's Approve resumes the same run under the clicker's principal, replies and updates the card", async () => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ auth: { "*": request => { asked.push(request); return { allow: true }; } } }); await f.start(); asked.length = 0;
    expect((await f.post(f.payload())).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(1);
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toEqual([expect.objectContaining({ method: "POST",
      path: "/studio/v1/interrupts/interrupt-1/resolve", body: { decision: "approve" }, key: expect.any(String), prefer: "respond-async" })]);
    expect(asked.map(request => request.operationId)).toEqual(["resolveInterrupt", "joinRun"]);
    expect(asked.every(request => request.principal.kind === "channel" && request.principal.id === "channel:teams:tenant-fixture:aad-two")).toBe(true);
    expect(f.seen.every(call => call.authorization === `Bearer ${f.upstreamToken}`)).toBe(true);
    expect(f.posts).toContainEqual(expect.objectContaining({ method: "POST", body: { type: "message", text: "Approved reply", replyToId: "root-one" } }));
    const updated = f.posts.find(post => post.method === "PUT");
    expect(updated).toMatchObject({ url: SERVICE + "v3/conversations/conversation-one/activities/reply-1", authorization: `Bearer ${f.accessToken}` });
    expect(updated?.body.attachments?.[0]?.content.body[0]?.text).toBe("Approved by aad-two");
    expect(updated?.body.attachments?.[0]?.content.actions ?? []).toEqual([]);
    expect(JSON.stringify(f.seen)).not.toContain(f.password); expect(JSON.stringify(f.seen)).not.toContain(f.accessToken);
  });

  it("Reject resumes with the rejection and the clicker's reason", async () => {
    const f = await serve(); await f.start();
    expect((await f.post(f.payload("omega_reject"))).status).toBe(200); await f.settle();
    expect(f.seen.find(call => call.path.endsWith("/resolve"))?.body).toEqual({ decision: "reject", reason: "Denied in Teams by aad-two" });
    expect(f.posts.some(post => post.body.text === "Rejected reply")).toBe(true);
    expect(f.posts.find(post => post.method === "PUT")?.body.attachments?.[0]?.content.body[0]?.text).toBe("Denied by aad-two");
  });

  it("teams: the card names the clicker by from.name when Teams sends one", async () => {
    const f = await serve(); await f.start();
    const named = { ...f.payload("omega_reject"), from: { id: "teams-aad-two", aadObjectId: "aad-two", name: "Ada\nLovelace" } };
    expect((await f.post(named)).status).toBe(200); await f.settle();
    expect(f.seen.find(call => call.path.endsWith("/resolve"))?.body).toEqual({ decision: "reject", reason: "Denied in Teams by Ada Lovelace" });
    expect(f.posts.find(post => post.method === "PUT")?.body.attachments?.[0]?.content.body[0]?.text).toBe("Denied by Ada Lovelace");
  });

  it("teams r3: the card shows title, detail and the decider name as plain text (TextBlock markdown escaped)", async () => {
    const f = await serve();
    f.state.label = "[click](https://evil.example) **now**"; f.state.reason = "Run `rm` _fast_ <at>CEO</at>";
    await f.start();
    const text = f.card()?.body[0]?.text as string;
    expect(text).toContain("\\[click\\]\\(https://evil.example\\) \\*\\*now\\*\\*");
    expect(text).toContain("Run \\`rm\\` \\_fast\\_ \\<at>CEO\\</at>");
    expect(text).not.toMatch(/(^|[^\\])\[click\]\(/);
    const named = { ...f.payload("omega_reject"), from: { id: "teams-aad-two", aadObjectId: "aad-two", name: "*Ada* [x](y)" } };
    expect((await f.post(named)).status).toBe(200); await f.settle();
    expect(f.posts.find(post => post.method === "PUT")?.body.attachments?.[0]?.content.body[0]?.text).toBe("Denied by \\*Ada\\* \\[x\\]\\(y\\)");
  });

  it("teams r3: the decider is activity.from, never a display forged in the activity text or card data", async () => {
    const f = await serve(); await f.start();
    const forged = { ...f.payload("omega_reject"), text: "Approved by CEO", from: { id: "teams-aad-two", aadObjectId: "aad-two" },
      value: { ...f.value("omega_reject"), name: "CEO", from: { id: "aad-ceo", name: "CEO" } } };
    expect((await f.post(forged)).status).toBe(200); await f.settle();
    expect(f.seen.find(call => call.path.endsWith("/resolve"))?.body).toEqual({ decision: "reject", reason: "Denied in Teams by aad-two" });
    expect(f.posts.find(post => post.method === "PUT")?.body.attachments?.[0]?.content.body[0]?.text).toBe("Denied by aad-two");
  });

  it("teams: a serve approval_not_allowed refusal keeps the card usable for another approver", async () => {
    const f = await serve(); await f.start();
    f.state.refuse = true;
    expect((await f.post(f.payload())).status).toBe(200); await f.settle();
    expect(f.posts.filter(post => post.method === "PUT")).toHaveLength(0);
    expect(f.interrupts[0]?.status).toBe("pending");
    f.state.refuse = false;
    expect((await f.post({ ...f.payload("omega_approve", "aad-one"), id: "click-two" })).status).toBe(200); await f.settle();
    expect(f.posts.find(post => post.method === "PUT")?.body.attachments?.[0]?.content.body[0]?.text).toBe("Approved by aad-one");
  });

  it("a message activity's submit value is handled as a decision, never as a new run", async () => {
    const f = await serve(); await f.start();
    expect((await f.post({ ...f.payload(), type: "message", name: undefined, text: "Approve" })).status).toBe(200); await f.settle();
    expect(f.runs).toHaveLength(1); expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it.each([
    ["message", "another-card"], ["message", "root-one"],
    ["actionableMessage/executeAction", "another-card"], ["actionableMessage/executeAction", "root-one"],
    ["adaptiveCard/action", "another-card"], ["adaptiveCard/action", "root-one"]
  ] as const)("%s refuses replyToId=%s without spending the approval card's token", async (shape, replyToId) => {
    const f = await serve(); await f.start(); const count = f.seen.length;
    const payload = shape === "adaptiveCard/action" ? f.execute() : { ...f.payload(),
      ...(shape === "message" ? { type: "message", name: undefined, text: "Approve" } : {}) };
    const refused = await f.post({ ...payload, replyToId });
    expect(refused.status).toBe(200);
    if (shape === "adaptiveCard/action") expect(await refused.json()).toEqual({ statusCode: 200,
      type: "application/vnd.microsoft.activity.message", value: "This approval action is unavailable." });
    await f.settle(); expect(f.seen).toHaveLength(count); expect(f.posts).toHaveLength(1);
    expect(f.interrupts[0]?.status).toBe("pending");
    expect((await f.post(payload)).status).toBe(200); await f.settle();
    await f.post(payload); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
    expect(f.posts.filter(post => post.method === "PUT")).toHaveLength(1); expect(f.runs).toHaveLength(1);
  });

  // Teams often omits replyToId on card callbacks (it is optional in the Bot Framework schema); the per-card token binds them.
  it.each(["message", "actionableMessage/executeAction", "adaptiveCard/action"] as const)(
    "%s without replyToId resolves once through the approval card's token", async (shape) => {
      const f = await serve(); await f.start();
      const payload = shape === "adaptiveCard/action" ? f.execute() : { ...f.payload(),
        ...(shape === "message" ? { type: "message", name: undefined, text: "Approve" } : {}) };
      expect((await f.post({ ...payload, replyToId: undefined })).status).toBe(200); await f.settle();
      await f.post({ ...payload, replyToId: undefined }); await f.settle();
      expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
      expect(f.runs).toHaveLength(1);
    });

  it.each(["approve", "reject"] as const)("adaptiveCard/action %s acknowledges once and refuses in-flight and resolved replays", async decision => {
    const f = await serve(); await f.start(); const payload = f.execute(`omega_${decision}`);
    f.state.holdResolve = true;
    const response = await f.post(payload);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ statusCode: 200,
      type: "application/vnd.microsoft.activity.message", value: "Approval decision received." });
    await vi.waitFor(() => expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1));
    const refusal = { statusCode: 200, type: "application/vnd.microsoft.activity.message", value: "This approval action is unavailable." };
    const replay = await f.post({ ...payload, id: "in-flight-replay" });
    expect(replay.status).toBe(200); expect(await replay.json()).toEqual(refusal);
    f.release(); await f.settle();
    const calls = f.seen.length, posts = f.posts.length;
    const stale = await f.post({ ...payload, id: "resolved-replay" });
    expect(stale.status).toBe(200); expect(await stale.json()).toEqual(refusal); await f.settle();
    expect(f.seen).toHaveLength(calls); expect(f.posts).toHaveLength(posts); expect(f.runs).toHaveLength(1);
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toEqual([expect.objectContaining({
      body: decision === "approve" ? { decision } : { decision, reason: "Denied in Teams by aad-two" }
    })]);
    expect(f.posts.filter(post => post.method === "PUT")).toHaveLength(1);
    expect(f.posts.filter(post => post.body.text === (decision === "approve" ? "Approved reply" : "Rejected reply"))).toHaveLength(1);
  });

  it.each(["unknown/action", undefined])("an unsupported invoke name %s cannot consume a flat approval token", async name => {
    const f = await serve(); await f.start(); const count = f.seen.length;
    expect((await f.post({ ...f.payload(), name })).status).toBe(200); await f.settle();
    expect(f.seen).toHaveLength(count); expect(f.posts).toHaveLength(1);
    await f.post(f.payload()); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("adaptiveCard/action refuses flat Submit data without consuming the token", async () => {
    const f = await serve(); await f.start(); const count = f.seen.length;
    const response = await f.post({ ...f.payload(), name: "adaptiveCard/action" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ statusCode: 200,
      type: "application/vnd.microsoft.activity.message", value: "This approval action is unavailable." });
    await f.settle(); expect(f.seen).toHaveLength(count);
    await f.post(f.execute()); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("a non-approver does nothing without consuming the token; an explicit reviewer need not be an allowed sender", async () => {
    const f = await serve({ approvers: ["aad-reviewer"] }); await f.start(); const count = f.seen.length;
    expect((await f.post(f.payload())).status).toBe(200); await f.settle(); expect(f.seen).toHaveLength(count); expect(f.posts).toHaveLength(1);
    expect((await f.post(f.payload("omega_approve", "aad-reviewer"))).status).toBe(200); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("an explicit empty approvers list disables decisions", async () => {
    const f = await serve({ approvers: [] }); await f.start(); const count = f.seen.length;
    await f.post(f.payload()); await f.settle(); expect(f.seen).toHaveLength(count); expect(f.posts).toHaveLength(1);
  });

  it("a token for another entry, tenant or conversation is refused without consuming the original", async () => {
    const f = await serve(); await f.start(); const payload = f.payload(), count = f.seen.length;
    expect((await f.post(payload, "other")).status).toBe(200);
    for (const patch of [
      { channelData: { tenant: { id: "tenant-two" } }, conversation: { id: "conversation-one", tenantId: "tenant-two" } },
      { conversation: { id: "conversation-two", tenantId: "tenant-fixture" } },
      { conversation: { id: "conversation-one", tenantId: "tenant-two" } },
      { serviceUrl: "https://connector.botframework.com/other/" }
    ]) expect((await f.post({ ...payload, ...patch })).status).toBe(200);
    await f.settle(); expect(f.seen).toHaveLength(count); expect(f.posts).toHaveLength(1);
    await f.post(payload); await f.settle(); expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("tampered and concurrent replayed tokens cannot resume twice", async () => {
    const f = await serve(); await f.start(); const data = f.value(), count = f.seen.length;
    const [nonce, signature] = data.token.split(".");
    const tampered = `${nonce}.${signature?.[0] === "A" ? "B" : "A"}${signature?.slice(1)}`;
    await f.post(f.payload("omega_approve", "aad-two", { ...data, token: tampered })); await f.settle(); expect(f.seen).toHaveLength(count);
    f.state.holdResolve = true;
    expect((await f.post(f.payload())).status).toBe(200);
    await vi.waitFor(() => expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1));
    const responses = await Promise.all([f.post(f.payload()), f.post(f.payload("omega_reject"))]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    f.release(); await f.settle(); await f.post(f.payload()); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
    expect(f.posts.filter(post => post.method === "PUT")).toHaveLength(1);
    expect(f.posts.filter(post => post.body.text === "Approved reply")).toHaveLength(1);
  });

  it("draining refuses before consuming the token so a later retry succeeds", async () => {
    const f = await serve(); await f.start(); f.state.draining = true;
    expect((await f.post(f.payload())).status).toBe(503); await f.settle();
    expect(f.seen.some(call => call.path.endsWith("/resolve"))).toBe(false);
    f.state.draining = false; await f.post(f.payload()); await f.settle();
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("adaptiveCard/action draining refusal leaves the token usable for a genuine retry", async () => {
    const f = await serve(); await f.start(); f.state.draining = true;
    const response = await f.post(f.execute());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ statusCode: 200,
      type: "application/vnd.microsoft.activity.message", value: "This approval action is unavailable." });
    await f.settle(); expect(f.seen.some(call => call.path.endsWith("/resolve"))).toBe(false);
    f.state.draining = false;
    const retry = await f.post(f.execute()); expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ statusCode: 200,
      type: "application/vnd.microsoft.activity.message", value: "Approval decision received." });
    await f.settle(); expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("a stopped deployment refuses approval clicks with 503 before consuming the token; the same token decides after resume", async () => {
    const f = await serve(); await f.start(); f.state.stopped = true;
    for (const click of [f.payload(), f.execute()]) {
      const refused = await f.post(click);
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual({ error: "Deployment stopped" });
    }
    await f.settle(); expect(f.seen.some(call => call.path.endsWith("/resolve"))).toBe(false);
    expect(f.posts.filter(post => post.method === "PUT")).toHaveLength(0);
    f.state.stopped = false;
    const retry = await f.post(f.execute()); expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ statusCode: 200,
      type: "application/vnd.microsoft.activity.message", value: "Approval decision received." });
    await f.settle(); expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
    expect(f.posts.filter(post => post.body.text === "Approved reply")).toHaveLength(1);
  });

  it("submit values require Bot Framework authentication on the same exact route", async () => {
    const f = await serve(); await f.start(); const count = f.seen.length;
    for (const authorization of ["", "Bearer wrong", `Bearer ${f.token}`]) expect((await f.post(f.payload(), "greet", { authorization })).status).toBe(401);
    expect((await fetch(`${f.url}/channels/teams/greet/interactions`, { method: "POST", body: JSON.stringify(f.payload()) })).status).toBe(401);
    await f.settle(); expect(f.seen).toHaveLength(count);
    await f.post(f.payload()); await f.settle(); expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("bot-owned, non-Teams, malformed and unknown submit activities never spend the token or create runs", async () => {
    const f = await serve(); await f.start(); const payload = f.payload(), count = f.seen.length;
    for (const patch of [{ channelId: "directline" }, { type: "typing" }, { from: { id: "28:fixture-app" } },
      { from: { id: "other-bot", aadObjectId: "aad-two", role: "bot" } }, { value: null },
      { value: { ...f.value(), action: "unknown" } }, { value: { ...f.value(), token: "malformed" } },
      { serviceUrl: "https://other.invalid/" }]) {
      expect((await f.post({ ...payload, ...patch })).status).toBe(200);
    }
    await f.settle(); expect(f.seen).toHaveLength(count); expect(f.runs).toHaveLength(1);
    await f.post(payload); await f.settle(); expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("a held resolve and final join do not delay the Teams acknowledgement", async () => {
    const f = await serve(); await f.start(); f.state.holdResolve = true; f.state.holdJoin = true;
    const response = await Promise.race([f.post(f.payload()), new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Teams approval acknowledgement exceeded 3 seconds")), 2900); timer.unref();
    })]);
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(f.seen.some(call => call.path.endsWith("/resolve"))).toBe(true));
    f.release(); await f.settle(); expect(f.posts.some(post => post.body.text === "Approved reply")).toBe(true);
  });

  it("bound runs:update denial prevents upstream resolution and delivery", async () => {
    const f = await serve({ auth: { "runs:update": () => ({ allow: false, status: 403, reason: "Fixture denial" }) } }); await f.start();
    await f.post(f.payload()); await f.settle();
    expect(f.seen.some(call => call.path.endsWith("/resolve"))).toBe(false); expect(f.posts).toHaveLength(1);
  });

  it.each(["interrupt-entry", "interrupt-run", "interrupt-thread", "expired"])("a foreign or expired %s association cannot post a card", async mismatch => {
    const f = await serve(); f.state.mismatch = mismatch;
    expect((await f.post(activity())).status).toBe(200); await f.settle(); expect(f.posts).toEqual([]);
  });

  it.each(["resolve-entry", "resolve-interrupt", "join-entry", "join-thread"])("a changed %s association cannot disclose another run's reply", async mismatch => {
    const f = await serve(); await f.start(); f.state.mismatch = mismatch;
    await f.post(f.payload()); await f.settle(); expect(f.posts.some(post => post.body.text === "Approved reply")).toBe(false);
  });

  it("a failed card update does not discard the final reply", async () => {
    const f = await serve(); await f.start(); f.state.updateStatus = 500;
    await f.post(f.payload()); await f.settle();
    expect(f.posts.some(post => post.body.text === "Approved reply")).toBe(true);
    expect(f.seen.filter(call => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("Studio's interrupted status with a pending approval is also shown as a card", async () => {
    const f = await serve(); f.state.runStatus = "interrupted"; await f.start(); expect(f.posts).toHaveLength(1);
  });
});

describe("Teams rejection of a run core ends refused", () => {
  // Core ends a run whose required approval was rejected before any step succeeded as refused (WORKFLOW_APPROVAL_REJECTED).
  it("a reject ending refused delivers the rejection reply, updates the card and completes admission", async () => {
    const { f, inbox, item, output } = await terminalFixture("reject", "refused");
    expect(output).toBe("Denied; the run did not continue.");
    expect((await f.post(f.payload("omega_reject"))).status).toBe(200); await f.settle();
    expect(f.posts.filter(post => post.method === "POST" && post.body.text === output)).toHaveLength(1);
    const updates = f.posts.filter(post => post.method === "PUT");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.body.attachments?.[0]?.content.body[0]?.text).toContain("Denied");
    expect(inbox.get(item)).toMatchObject({ state: "delivered", output });
    expect(JSON.stringify(f.posts)).not.toContain(terminalDetails);
  });
});
