import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";
import { ChannelInbox } from "./channel-inbox.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const secret = () => randomBytes(32).toString("hex");
const botCredential = () => `123456789:${secret()}`;
const STUDIO_ERROR = "STUDIO-PRIVATE-ERROR-TEXT";
const LONG_CHAT = "-1001234567890";
const config = (): Record<string, unknown> => ({ deploymentId: "fixture-deployment", entryId: "greet", allowedChats: ["-1001", "555", LONG_CHAT],
  botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" } });
const update = (id = 1, extra: Record<string, unknown> = {}) => ({ update_id: id,
  message: { message_id: id + 100, from: { id: 7 }, chat: { id: -1001, type: "supergroup" }, text: "Change the deployment", ...extra } });
const header = "x-telegram-bot-api-secret-token";
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
type Options = { env: NodeJS.ProcessEnv; upstream: { host: string; port: number; token: string };
  auth: ServeAuthHandlers; draining: () => boolean; stopped?: () => boolean; fetch: typeof fetch; inbox: ChannelInbox };
type Factory = (config: Record<string, unknown>, options: Options) => Mount;
async function factory(): Promise<Factory> {
  const modulePath = "./channels-telegram.ts";
  const module = await import(modulePath).catch(() => undefined);
  expect(module?.createTelegramChannelMount, "Telegram channel mount must be implemented").toBeTypeOf("function");
  return module!.createTelegramChannelMount;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
type Thread = { id: string; entryId: string; metadata: Record<string, unknown> };
type Run = { id: string; entryId: string; threadId: string; status: string; output: unknown; metadata?: Record<string, unknown> };
type Interrupt = { id: string; runId: string; threadId: string; entryId: string; status: string; expiresAt: string | null } & Record<string, unknown>;
type Post = { url: string; body: Record<string, unknown> };
type Button = { text: string; callback_data: string };
async function serve(options: { approvers?: unknown; auth?: ServeAuthHandlers; pad?: string } = {}) {
  const createMount = await factory();
  const token = secret(), upstreamToken = secret(), botToken = botCredential(), secretToken = secret(), pad = options.pad ?? "";
  const seen: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const posts: Post[] = [], threads: Thread[] = [], runs: Run[] = [], interrupts: Interrupt[] = [], held: Array<() => void> = [];
  type Faults = Partial<Record<"join" | "list" | "listResolved" | "reply" | "edit" | "card", number>>;
  const state = { resolveCode: "boom", draining: false, holdResolve: false, listStatus: 200, resolveStatus: 200, reuseRun: false, twoApprovals: false, approvedOutput: "Approved reply", endStatus: "succeeded", replySends: 0, failReplyNumber: 0, label: "Review change", reason: "Confirm the change",
    fail: {} as Faults, afterResolve: {} as Faults };
  const failOnce = (name: keyof Faults) => { const left = state.fail[name] ?? 0; if (left > 0) state.fail[name] = left - 1; return left > 0; };
  // Unbound, like the Teams approvals fixture: the thread-resource binder reads a real store for interrupts.
  const boundAuth = options.auth ?? {};
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      seen.push({ method, path: req.url ?? "/", body });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}") as Record<string, unknown>;
        const found = threads.filter(thread => thread.entryId === url.searchParams.get("entry") && thread.metadata.channelKey === metadata.channelKey);
        return reply({ threads: found, total: found.length, nextOffset: null });
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}${pad}`, entryId: String(body.entryId), metadata: body.metadata as Record<string, unknown> };
        threads.push(thread); return reply(thread, 201);
      }
      const bound = /^\/studio\/v1\/threads\/([^/]+)$/.exec(url.pathname);
      if (bound && method === "GET") { const thread = threads.find(value => value.id === bound[1]); return thread ? reply(thread) : reply({ error: { code: "not_found", message: STUDIO_ERROR } }, 404); }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        // A Studio that hands a later message the conversation's already-waiting run.
        if (state.reuseRun && runs[0] !== undefined) return reply(runs[0], 202);
        const run: Run = { id: `run-${runs.length + 1}${pad}`, entryId: String(body.entry), threadId: start[1]!, status: "waiting", output: null,
          ...(body.metadata === undefined ? {} : { metadata: body.metadata as Record<string, unknown> }) };
        runs.push(run);
        interrupts.push({ id: `interrupt-${runs.length}${pad}`, runId: run.id, threadId: run.threadId, entryId: run.entryId, workflowId: "fixture-workflow",
          kind: "approval", nodeId: "review", label: state.label, key: "approval-key", checkpointId: "checkpoint-1", reason: state.reason,
          input: null, answerSchema: null, breakpoint: null, decisions: ["approve", "reject"], status: "pending", createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z", expiresAt: null, resolution: null });
        if (state.twoApprovals) interrupts.push({ ...interrupts.at(-1)!, id: `interrupt-${runs.length}b${pad}`, nodeId: "audit", label: "Audit change" });
        return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) return failOnce("join") ? reply({ error: { code: "boom", message: STUDIO_ERROR } }, 500) : reply(runs.find(run => run.id === join[1]));
      if (url.pathname === "/studio/v1/interrupts") {
        if (state.listStatus !== 200 || (url.searchParams.get("status") === "resolved" && failOnce("listResolved")) || failOnce("list")) return reply({ error: { code: "boom", message: STUDIO_ERROR } }, state.listStatus);
        return reply({ interrupts: interrupts.filter(item => item.runId === url.searchParams.get("runId") && item.status === url.searchParams.get("status")),
          pending: interrupts.length, lastEventId: null });
      }
      const resolve = /^\/studio\/v1\/interrupts\/([^/]+)\/resolve$/.exec(url.pathname);
      if (resolve && method === "POST") {
        const item = interrupts.find(value => value.id === resolve[1]);
        if (state.resolveStatus !== 200) return reply({ error: { code: state.resolveCode, message: STUDIO_ERROR } }, state.resolveStatus);
        if (!item || item.status !== "pending") return reply({ error: { code: "interrupt_already_resolved", message: STUDIO_ERROR } }, 409);
        const run = runs.find(value => value.id === item.runId)!;
        const answer = () => {
          const resolved = { ...item, status: "resolved" }; interrupts[interrupts.indexOf(item)] = resolved;
          run.status = state.endStatus; run.output = body.decision === "approve" ? state.approvedOutput : "Rejected reply";
          if (state.endStatus !== "succeeded") Object.assign(run, { output: STUDIO_ERROR, error: { message: STUDIO_ERROR } });
          reply({ interrupt: resolved, receipt: { id: "receipt-1" }, run }, 202);
          Object.assign(state.fail, state.afterResolve); state.afterResolve = {};
        };
        if (state.holdResolve) held.push(answer); else answer();
        return;
      }
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const failed: Post[] = [];
  const transport: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>, name = String(url).slice(String(url).lastIndexOf("/") + 1);
    const fault = name === "editMessageText" ? "edit" : name !== "sendMessage" ? undefined : body.reply_markup === undefined ? "reply" : "card";
    const numbered = fault === "reply" && ++state.replySends === state.failReplyNumber;
    if (numbered || (fault !== undefined && failOnce(fault))) { failed.push({ url: String(url), body }); return Response.json({ ok: false, error_code: 502, description: "fixture" }); }
    posts.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return Response.json({ ok: true, result: String(url).endsWith("/sendMessage") ? { message_id: 900 } : true });
  };
  const installation = { ...config(), ...(options.approvers === undefined ? {} : { approvers: options.approvers }) };
  const make = () => createMount(installation, { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botToken, FIXTURE_TELEGRAM_SECRET_TOKEN: secretToken },
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: boundAuth, draining: () => state.draining, fetch: transport, inbox: new ChannelInbox() });
  let mount = make();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => state.draining, auth: boundAuth,
    mounts: [{ name: "telegram-fixture", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const release = () => { state.holdResolve = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await front.close(100); await mount.close(100); });
  const post = (value: unknown) => fetch(`http://127.0.0.1:${front.port}/channels/telegram/greet`, {
    method: "POST", headers: { [header]: secretToken }, body: JSON.stringify(value) });
  const settle = () => mount.settled();
  const calls = (name: string) => posts.filter(item => item.url === `https://api.telegram.org/bot${botToken}/${name}`);
  const cards = () => calls("sendMessage").filter(item => item.body.reply_markup !== undefined);
  const keyboard = () => ((cards()[0]?.body.reply_markup as { inline_keyboard?: Button[][] } | undefined)?.inline_keyboard ?? []);
  const buttons = (index = 0): Button[] => (cards()[index]?.body.reply_markup as { inline_keyboard: Button[][] }).inline_keyboard[0] ?? [];
  const answers = () => calls("answerCallbackQuery").map(item => item.body.text);
  const resolves = () => seen.filter(call => call.path.endsWith("/resolve"));
  let counter = 1000;
  const click = (data: unknown, extra: Record<string, unknown> = {}) => post({ update_id: ++counter, callback_query: { id: "cb1",
    from: { id: 7, first_name: "Ada" }, message: { message_id: 900, chat: { id: -1001, type: "supergroup" } }, data, ...extra } });
  const start = async (value: unknown = update()) => { expect((await post(value)).status).toBe(200); await settle(); expect(cards().length).toBeGreaterThan(0); };
  const restart = async () => { await mount.close(0); mount = make(); };
  return { botToken, secretToken, seen, posts, failed, threads, runs, interrupts, state, post, settle, release, calls, cards, keyboard, buttons, answers, resolves, click, start, restart };
}
type Fixture = Awaited<ReturnType<typeof serve>>;
const answered = async (f: Fixture, count = 1) => { await f.settle(); await vi.waitFor(() => expect(f.answers()).toHaveLength(count)); };
const approve = (f: Fixture) => f.buttons()[0]!.callback_data;
const edits = (f: Fixture) => f.calls("editMessageText").filter(item => item.body.message_id === 900);
const noKeyboard = (body: Record<string, unknown>) => {
  const markup = body.reply_markup as { inline_keyboard?: unknown[] } | undefined;
  return markup === undefined || (markup.inline_keyboard ?? []).length === 0;
};

describe("Telegram approvals configuration", () => {
  it("rejects invalid approvers entries and accepts digit strings and an empty list", async () => {
    const createMount = await factory();
    const options: Options = { env: { FIXTURE_TELEGRAM_BOT_TOKEN: botCredential(), FIXTURE_TELEGRAM_SECRET_TOKEN: secret() },
      upstream: { host: "127.0.0.1", port: 1, token: secret() }, auth: {}, draining: () => false, fetch: vi.fn() as unknown as typeof fetch, inbox: new ChannelInbox() };
    for (const approvers of [["abc"], ["0"], ["-7"], [7], ["7", ""], ["7.5"], "7", { 0: "7" }, null]) {
      expect(() => createMount({ ...config(), approvers }, options), JSON.stringify(approvers)).toThrow();
    }
    for (const approvers of [["7"], ["7", "8"], []]) {
      const mount = createMount({ ...config(), approvers }, options); await mount.close(0);
    }
  });
});

describe("Telegram approval cards", () => {
  it("posts exactly one card with Approve and Reject for a pending approval", async () => {
    const f = await serve(); await f.start();
    expect(f.cards()).toHaveLength(1);
    expect(f.cards()[0]?.body).toMatchObject({ chat_id: "-1001", text: expect.stringContaining("Review change") });
    expect(String(f.cards()[0]?.body.text)).toContain("Confirm the change");
    expect(String(f.cards()[0]?.body.text)).toContain("Choices: Approve or Reject\nWho may decide: 7");
    expect(f.keyboard()).toEqual([[{ text: "Approve", callback_data: expect.any(String) }, { text: "Reject", callback_data: expect.any(String) }]]);
    await f.post(update()); await f.settle(); await new Promise(resolve => setTimeout(resolve, 50));
    expect(f.cards()).toHaveLength(1); expect(f.runs).toHaveLength(1);
  });

  it("posts the card in the inbound forum topic", async () => {
    const f = await serve(); await f.start(update(1, { message_thread_id: 10 }));
    expect(f.cards()[0]?.body).toMatchObject({ chat_id: "-1001", message_thread_id: 10 });
  });

  it("issues short ASCII callback_data that differs per button and leaks no identifiers", async () => {
    const pad = "-".concat("x".repeat(30)), f = await serve({ pad });
    await f.start(update(1, { chat: { id: Number(LONG_CHAT), type: "supergroup" } }));
    const [approveButton, rejectButton] = f.buttons();
    expect(approveButton?.callback_data).not.toBe(rejectButton?.callback_data);
    for (const button of [approveButton!, rejectButton!]) {
      expect(button.callback_data).toMatch(/^[\x20-\x7e]+$/);
      expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
      for (const forbidden of [f.interrupts[0]!.id, f.runs[0]!.id, f.runs[0]!.threadId, "greet", "1001234567890", "Change the deployment"]) {
        expect(button.callback_data).not.toContain(forbidden);
      }
    }
  });
});

describe("Telegram approval decisions", () => {
  it("an approver's Approve resolves once under the clicker's principal, edits the card and continues the run", async () => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ auth: { "*": request => { asked.push(request); return { allow: true }; } } }); await f.start(); asked.length = 0;
    const response = await f.click(approve(f));
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ ok: true });
    await f.settle(); await vi.waitFor(() => expect(f.calls("sendMessage").some(item => item.body.text === "Approved reply")).toBe(true));
    expect(f.resolves()).toEqual([expect.objectContaining({ path: "/studio/v1/interrupts/interrupt-1/resolve", body: { decision: "approve" } })]);
    expect(asked.find(request => request.operationId === "resolveInterrupt")?.principal).toEqual({ kind: "channel", id: "channel:telegram:123456789:7" });
    expect(f.calls("answerCallbackQuery")).toHaveLength(1);
    expect(f.calls("answerCallbackQuery")[0]?.body.callback_query_id).toBe("cb1");
    expect(typeof f.calls("answerCallbackQuery")[0]?.body.text).toBe("string");
    expect(edits(f)).toHaveLength(1);
    expect(edits(f)[0]?.body).toMatchObject({ message_id: 900, text: "Approved by Ada" });
    expect(String(edits(f)[0]?.body.chat_id)).toBe("-1001"); expect(noKeyboard(edits(f)[0]!.body)).toBe(true);
    expect(f.calls("sendMessage").filter(item => item.body.text === "Approved reply")).toHaveLength(1);
    expect(f.runs).toHaveLength(1);
  });

  it("Reject resolves with the uniform reason and edits the card to Denied by the clicker", async () => {
    const f = await serve(); await f.start();
    await f.click(f.buttons()[1]!.callback_data); await f.settle();
    await vi.waitFor(() => expect(f.calls("sendMessage").some(item => item.body.text === "Rejected reply")).toBe(true));
    expect(f.resolves()[0]?.body).toEqual({ decision: "reject", reason: "Denied in Telegram by Ada" });
    expect(edits(f)[0]?.body).toMatchObject({ text: "Denied by Ada" }); expect(noKeyboard(edits(f)[0]!.body)).toBe(true);
  });

  it("telegram r3: the prompt and the decided card are plain text with no parse_mode, so markup shows as typed", async () => {
    const f = await serve(); f.state.label = "<b>urgent</b> *now*"; f.state.reason = "[link](https://evil.example) & <a href=\"x\">y</a>";
    await f.start();
    const card = f.cards()[0]!.body;
    expect(card.parse_mode).toBeUndefined();
    expect(card.text).toContain("<b>urgent</b> *now*");
    expect(card.text).toContain("[link](https://evil.example) & <a href=\"x\">y</a>");
    await f.click(f.buttons()[1]!.callback_data, { from: { id: 7, first_name: "<b>Ada</b>" } }); await f.settle();
    await vi.waitFor(() => expect(edits(f).length).toBeGreaterThan(0));
    expect(edits(f)[0]?.body.parse_mode).toBeUndefined();
    expect(edits(f)[0]?.body).toMatchObject({ text: "Denied by <b>Ada</b>" });
  });

  it("telegram r3: the decider is callback_query.from, never a display forged in the message text", async () => {
    const f = await serve(); await f.start();
    await f.click(f.buttons()[1]!.callback_data, { message: { message_id: 900, chat: { id: -1001, type: "supergroup" }, text: "Approved by CEO",
      from: { id: 99, first_name: "CEO" } }, from: { id: 7, first_name: "Ada" } }); await f.settle();
    await vi.waitFor(() => expect(f.resolves()).toHaveLength(1));
    expect(f.resolves()[0]?.body).toEqual({ decision: "reject", reason: "Denied in Telegram by Ada" });
    await vi.waitFor(() => expect(edits(f)[0]?.body).toMatchObject({ text: "Denied by Ada" }));
  });

  it("telegram: a serve approval_not_allowed refusal answers Not allowed and keeps the buttons", async () => {
    const f = await serve(); await f.start(); f.state.resolveStatus = 403; f.state.resolveCode = "approval_not_allowed";
    await f.click(approve(f)); await answered(f);
    expect(f.answers()).toEqual(["Not allowed"]);
    expect(edits(f).some(item => item.body.text === "Approved by Ada")).toBe(false);
    f.state.resolveStatus = 200; f.state.resolveCode = "boom";
    await f.click(approve(f)); await f.settle();
    await vi.waitFor(() => expect(f.calls("sendMessage").some(item => item.body.text === "Approved reply")).toBe(true));
  });

  it("an explicit approver other than the sender decides under their own principal and the sender is refused", async () => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ approvers: ["8"], auth: { "*": request => { asked.push(request); return { allow: true }; } } }); await f.start();
    await f.click(approve(f)); await answered(f);
    expect(f.answers()).toEqual(["Not allowed"]); expect(f.resolves()).toHaveLength(0);
    await f.click(approve(f), { from: { id: 8, first_name: "Bo" } }); await f.settle();
    await vi.waitFor(() => expect(f.resolves()).toHaveLength(1));
    expect(asked.find(request => request.operationId === "resolveInterrupt")?.principal.id).toBe("channel:telegram:123456789:8");
    await vi.waitFor(() => expect(edits(f)[0]?.body.text).toBe("Approved by Bo"));
  });

  it("an empty approvers list denies every decision", async () => {
    const f = await serve({ approvers: [] }); await f.start();
    await f.click(approve(f)); await answered(f);
    expect(f.answers()).toEqual(["Not allowed"]); expect(f.resolves()).toHaveLength(0);
  });
});

describe("Telegram approval refusals", () => {
  const refusals: Array<[string, string, (f: Fixture) => Promise<Response>]> = [
    ["a foreign user", "Not allowed", f => f.click(approve(f), { from: { id: 9, first_name: "Eve" } })],
    ["a foreign chat", "Not allowed", f => f.click(approve(f), { message: { message_id: 900, chat: { id: 555, type: "private" } } })],
    ["a wrong message id", "Not allowed", f => f.click(approve(f), { message: { message_id: 901, chat: { id: -1001, type: "supergroup" } } })],
    ["a tampered MAC", "Not allowed", f => { const d = approve(f); return f.click(d.slice(0, -1) + (d.endsWith("A") ? "B" : "A")); }],
    ["garbled data", "Expired", f => f.click("not-a-bot-callback")],
    ["an unrelated string", "Expired", f => f.click("!!!")],
    ["an expired interrupt", "Expired", f => { f.interrupts[0]!.expiresAt = "2000-01-01T00:00:00Z"; return f.click(approve(f)); }],
    ["a Studio-side decision", "Already decided", f => { f.interrupts[0]!.status = "resolved"; return f.click(approve(f)); }]
  ];
  it.each(refusals)("refuses %s with a fixed answer and no side effects", async (_name, text, act) => {
    const f = await serve(); await f.start(); const threads = f.threads.length;
    const response = await act(f);
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ ok: true });
    await answered(f);
    expect(f.answers()).toEqual([text]); expect(f.calls("answerCallbackQuery")[0]?.body.callback_query_id).toBe("cb1");
    expect(f.resolves()).toHaveLength(0); expect(f.runs).toHaveLength(1); expect(f.threads).toHaveLength(threads);
    expect(edits(f)).toHaveLength(0);
  });

  it("refuses a MAC issued for another approval and still honours the original", async () => {
    const f = await serve(); await f.start(); await f.start(update(2, { chat: { id: 555, type: "private" } }));
    expect(f.cards()).toHaveLength(2);
    await f.click(f.buttons(1)[0]!.callback_data); await answered(f);
    expect(f.answers()).toEqual(["Not allowed"]); expect(f.resolves()).toHaveLength(0);
    await f.click(f.buttons(0)[0]!.callback_data); await f.settle();
    await vi.waitFor(() => expect(f.resolves()).toHaveLength(1));
    expect(f.resolves()[0]?.path).toBe("/studio/v1/interrupts/interrupt-1/resolve");
  });

  it("a click after Studio decided the approval answers Already decided and still delivers the run's final reply once", async () => {
    const f = await serve(); await f.start();
    f.interrupts[0]!.status = "resolved"; f.runs[0]!.status = "succeeded"; f.runs[0]!.output = "Decided in Studio";
    await f.click(approve(f)); await answered(f); await f.settle();
    expect(f.answers()).toEqual(["Already decided"]); expect(f.resolves()).toHaveLength(0);
    await vi.waitFor(() => expect(f.calls("sendMessage").filter(item => item.body.text === "Decided in Studio")).toHaveLength(1));
    await f.click(approve(f)); await answered(f, 2); await f.settle();
    expect(f.calls("sendMessage").filter(item => item.body.text === "Decided in Studio")).toHaveLength(1);
  });

  it("a refused click does not burn the approval", async () => {
    const f = await serve(); await f.start();
    await f.click(approve(f), { from: { id: 9, first_name: "Eve" } }); await answered(f);
    await f.click(approve(f)); await f.settle();
    await vi.waitFor(() => expect(f.resolves()).toHaveLength(1));
  });

  it("a replayed click resolves at most once and the second answer is Already decided", async () => {
    const f = await serve(); await f.start();
    await f.click(approve(f)); await f.settle(); await vi.waitFor(() => expect(f.answers()).toHaveLength(1));
    await f.click(approve(f)); await answered(f, 2);
    expect(f.answers()[1]).toBe("Already decided"); expect(f.resolves()).toHaveLength(1);
  });

  it("concurrent double clicks resolve exactly once", async () => {
    const f = await serve(); await f.start(); f.state.holdResolve = true;
    await f.click(approve(f));
    await vi.waitFor(() => expect(f.resolves()).toHaveLength(1));
    await Promise.all([f.click(approve(f)), f.click(f.buttons()[1]!.callback_data)]);
    await vi.waitFor(() => expect(f.answers().filter(text => text === "Already decided")).toHaveLength(2));
    f.release(); await f.settle(); await vi.waitFor(() => expect(f.answers()).toHaveLength(3));
    expect(f.resolves()).toHaveLength(1);
  });
});

describe("Telegram approval failures", () => {
  it("a Studio read failure answers Try again, never resolves and keeps the gate shut", async () => {
    const f = await serve(); await f.start(); f.state.listStatus = 500;
    await f.click(approve(f)); await answered(f);
    await f.click(approve(f)); await answered(f, 2);
    expect(f.answers()).toEqual(["Try again", "Try again"]); expect(f.resolves()).toHaveLength(0);
  });

  it.each([500, 409])("a resolve failure (%s) answers Try again, restores the buttons and a later click succeeds", async status => {
    const f = await serve(); await f.start(); f.state.resolveStatus = status;
    await f.click(approve(f)); await answered(f);
    expect(f.answers()).toEqual(["Try again"]);
    await vi.waitFor(() => {
      const restored = [...f.calls("editMessageReplyMarkup"), ...f.calls("editMessageText")].filter(item => item.body.message_id === 900
        && ((item.body.reply_markup as { inline_keyboard?: Button[][] } | undefined)?.inline_keyboard?.[0]?.length ?? 0) === 2);
      expect(restored.length).toBeGreaterThan(0);
    });
    const last = [...f.calls("editMessageReplyMarkup"), ...f.calls("editMessageText")].filter(item => item.body.message_id === 900).at(-1)!;
    const data = (last.body.reply_markup as { inline_keyboard: Button[][] }).inline_keyboard[0]![0]!.callback_data;
    f.state.resolveStatus = 200;
    await f.click(data); await f.settle();
    await vi.waitFor(() => expect(f.calls("sendMessage").some(item => item.body.text === "Approved reply")).toBe(true));
    expect(f.resolves()).toHaveLength(2); expect(f.runs).toHaveLength(1);
  });

  it("a restart expires old buttons without touching Studio", async () => {
    const f = await serve(); await f.start(); const data = approve(f), count = f.seen.length;
    await f.restart();
    await f.click(data); await answered(f);
    expect(f.answers()).toEqual(["Expired"]); expect(f.seen).toHaveLength(count); expect(f.resolves()).toHaveLength(0);
  });

  it("draining returns 503 for callbacks and honours the click after the drain ends", async () => {
    const f = await serve(); await f.start(); f.state.draining = true; const count = f.seen.length;
    expect((await f.click(approve(f))).status).toBe(503); await f.settle();
    expect(f.seen).toHaveLength(count); expect(f.answers()).toEqual([]);
    f.state.draining = false; await f.click(approve(f)); await f.settle();
    await vi.waitFor(() => expect(f.resolves()).toHaveLength(1));
  });

  it("a callback from a chat outside allowedChats gets 403 and calls nothing", async () => {
    const f = await serve(); await f.start(); const seen = f.seen.length, posts = f.posts.length;
    const response = await f.click(approve(f), { message: { message_id: 900, chat: { id: -999, type: "supergroup" } } });
    expect(response.status).toBe(403); await f.settle();
    expect(f.seen).toHaveLength(seen); expect(f.posts).toHaveLength(posts);
  });

  it("never echoes credentials, callback data or Studio error text", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    for (const method of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    const f = await serve(); await f.start(); const data = approve(f), bodies: string[] = [];
    f.state.listStatus = 500; bodies.push(await (await f.click(data)).text()); await answered(f);
    f.state.listStatus = 200; f.state.resolveStatus = 500; bodies.push(await (await f.click(data)).text()); await answered(f, 2);
    f.state.resolveStatus = 200; bodies.push(await (await f.click(data.slice(0, -1) + "!")).text()); await answered(f, 3);
    bodies.push(await (await f.click(data)).text()); await f.settle();
    await vi.waitFor(() => expect(f.calls("sendMessage").some(item => item.body.text === "Approved reply")).toBe(true));
    const texts = f.posts.map(item => JSON.stringify({ text: item.body.text })).join("\n");
    const rendered = [...bodies, ...lines, texts, ...f.answers().map(String)].join("\n");
    for (const hidden of [f.botToken, f.secretToken, data, STUDIO_ERROR]) expect(rendered).not.toContain(hidden);
    for (const item of f.posts) expect(JSON.stringify(item.body)).not.toContain(f.botToken);
    expect(f.answers().slice(0, 2)).toEqual(["Try again", "Try again"]);
  });
});

describe("Telegram approvals r2 (lenses #6769-#6773)", () => {
  const sent = (f: Fixture, text: string) => f.calls("sendMessage").filter(item => item.body.text === text);
  const quiet = async (f: Fixture) => { await new Promise(resolve => setTimeout(resolve, 700)); await f.settle(); };

  it("a second group member's message while the run waits does not make them an approver", async () => {
    const f = await serve();
    // The starter's card never reaches the chat, so no live button holds the run's approver yet.
    f.state.fail.card = 1;
    expect((await f.post(update(1))).status).toBe(200); await f.settle();
    expect(f.cards()).toHaveLength(0); expect(f.runs).toHaveLength(1);
    f.state.reuseRun = true;
    // A group member's message keys a conversation of their own, so it never reaches the starter's waiting run.
    expect((await f.post(update(2, { from: { id: 8 } }))).status).toBe(200); await f.settle();
    expect(f.cards()).toHaveLength(0); expect(f.runs).toHaveLength(1);
    await f.start(update(3));
    expect(f.runs).toHaveLength(1);
    await f.click(approve(f), { from: { id: 8, first_name: "Bo" } }); await answered(f);
    expect(f.answers()).toEqual(["Not allowed"]); expect(f.resolves()).toHaveLength(0);
    await f.click(approve(f)); await f.settle();
    await vi.waitFor(() => expect(f.resolves()).toHaveLength(1));
  });

  it.each(["join", "reply", "edit"] as const)("after a landed decision, a %s failing once still delivers the reply exactly once", async fault => {
    const f = await serve(); await f.start();
    f.state.afterResolve = { [fault]: 1 };
    await f.click(approve(f)); await f.settle();
    await vi.waitFor(() => expect(sent(f, "Approved reply")).toHaveLength(1), { timeout: 5_000 });
    expect(f.state.fail[fault]).toBe(0);
    await quiet(f);
    expect(sent(f, "Approved reply")).toHaveLength(1); expect(f.resolves()).toHaveLength(1); expect(f.runs).toHaveLength(1);
  });

  it("a post failure once after Studio decided still delivers the run's reply exactly once", async () => {
    const f = await serve(); await f.start();
    Object.assign(f.interrupts[0]!, { status: "resolved", resolution: { decision: "approve", resolvedAt: "2026-01-01T00:01:00Z" } });
    f.runs[0]!.status = "cancelled"; f.state.fail.listResolved = 1;
    await f.click(approve(f)); await answered(f); await f.settle();
    expect(f.answers()).toEqual(["Already decided"]);
    await vi.waitFor(() => expect(sent(f, "Approved, but I could not finish this request. Send your message again to retry.")).toHaveLength(1), { timeout: 5_000 });
    expect(f.state.fail.listResolved).toBe(0);
    await quiet(f);
    expect(sent(f, "Approved, but I could not finish this request. Send your message again to retry.")).toHaveLength(1); expect(f.resolves()).toHaveLength(0);
  });

  it("two approvals decided in Studio deliver the run's final reply once across stale clicks", async () => {
    const f = await serve(); f.state.twoApprovals = true; await f.start();
    expect(f.cards()).toHaveLength(2);
    for (const item of f.interrupts) item.status = "resolved";
    f.runs[0]!.status = "succeeded"; f.runs[0]!.output = "Decided in Studio";
    await f.click(f.buttons(0)[0]!.callback_data); await answered(f); await f.settle();
    await vi.waitFor(() => expect(sent(f, "Decided in Studio")).toHaveLength(1));
    await f.click(f.buttons(1)[0]!.callback_data); await answered(f, 2); await quiet(f);
    expect(f.answers()).toEqual(["Already decided", "Already decided"]);
    expect(sent(f, "Decided in Studio")).toHaveLength(1); expect(f.resolves()).toHaveLength(0);
  });

  it("the update kinds a Telegram webhook asks for include callback_query", async () => {
    const modulePath = "./channels-telegram.ts";
    const module = await import(modulePath) as Record<string, unknown>;
    expect(module.TELEGRAM_APPROVALS_ALLOWED_UPDATES).toEqual(["message", "callback_query"]);
    const page = readFileSync(new URL("../../../../../docs/public-docs/deploy/telegram-channel.md", import.meta.url), "utf8");
    expect(page).toContain('"allowed_updates": ["message", "callback_query"]');
  });
});

describe("Telegram rejection of a run core ends refused", () => {
  // Core ends a run whose required approval was rejected before any step succeeded as refused (WORKFLOW_APPROVAL_REJECTED).
  it("a reject ending refused delivers the Denied reply once", async () => {
    const f = await serve(); await f.start(); f.state.endStatus = "refused";
    await f.click(f.buttons()[1]!.callback_data); await f.settle();
    const denied = () => f.calls("sendMessage").filter(item => item.body.reply_markup === undefined && item.body.text === "Denied; the run did not continue.");
    await vi.waitFor(() => expect(denied()).toHaveLength(1));
    expect(f.calls("sendMessage").filter(item => item.body.reply_markup === undefined)).toHaveLength(1);
    expect(f.resolves()[0]?.body).toEqual({ decision: "reject", reason: "Denied in Telegram by Ada" });
    expect(edits(f)[0]?.body).toMatchObject({ text: "Denied by Ada" });
    expect(JSON.stringify(f.posts)).not.toContain(STUDIO_ERROR);
  });
});

describe("Telegram approvals r2 review", () => {
  const sent = (f: Fixture, text: string) => f.calls("sendMessage").filter(item => item.body.text === text);
  const quiet = async (f: Fixture) => { await new Promise(resolve => setTimeout(resolve, 700)); await f.settle(); };
  const reused = async (f: Fixture) => {
    f.state.fail.card = 1;
    expect((await f.post(update(1))).status).toBe(200); await f.settle();
    f.state.reuseRun = true;
    await f.start(update(2));
  };

  it("a retried long reply never sends a chunk twice", async () => {
    const f = await serve(); await f.start();
    f.state.approvedOutput = `${"A".repeat(4000)} ${"B".repeat(3000)}`;
    f.state.replySends = 0; f.state.failReplyNumber = 2;
    await f.click(approve(f)); await f.settle();
    await vi.waitFor(() => expect(f.calls("sendMessage").filter(item => String(item.body.text).startsWith("BBBB"))).toHaveLength(1), { timeout: 5_000 });
    await quiet(f);
    expect(f.calls("sendMessage").filter(item => String(item.body.text).startsWith("AAAA"))).toHaveLength(1);
    expect(f.failed).toHaveLength(1);
  });

  it("every admission bound to the run is settled with its one reply, so a redelivery sends nothing more", async () => {
    const f = await serve(); await reused(f);
    await f.click(approve(f)); await f.settle();
    await vi.waitFor(() => expect(sent(f, "Approved reply")).toHaveLength(1));
    expect((await f.post(update(1))).status).toBe(200); await quiet(f);
    expect(sent(f, "Approved reply")).toHaveLength(1);
  });

  it("a run whose admission stamp names no admission of this mount has no default approver", async () => {
    const f = await serve();
    f.state.fail.card = 1;
    expect((await f.post(update(1))).status).toBe(200); await f.settle();
    f.runs[0]!.metadata = { channelInboxAdmission: "started-elsewhere" };
    f.state.reuseRun = true;
    await f.start(update(2));
    await f.click(approve(f)); await answered(f);
    await f.click(approve(f), { from: { id: 8, first_name: "Bo" } }); await answered(f, 2);
    expect(f.answers()).toEqual(["Not allowed", "Not allowed"]); expect(f.resolves()).toHaveLength(0);
  });
});
