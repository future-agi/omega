import { stoppedSteps, STOPPED_LINE } from "../../../fixtures/agent-step-record.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { StudioClient, type StudioInterrupt } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";
import { ChannelInbox } from "./channel-inbox.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";
import { createWhatsAppChannelMount } from "./channels-whatsapp.js";
import { createWhatsAppApprovals } from "./channels-whatsapp-approvals.js";

// WhatsApp reply-button approvals. Wire shapes: Cloud API interactive "button" message out, and an inbound
// `interactive.button_reply` message in (https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages).
// A fake Studio and a fake Cloud API stand in for both ends; no key and no network is used.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.useRealTimers(); }
});
const secret = () => randomBytes(32).toString("hex");
const SENDER = "15550001111", OTHER = "15550002222";
type Mount = ServeMount & { settled(): Promise<void>; close(graceMs: number): Promise<void> };
type Run = { id: string; entryId: string; threadId: string; status: string; output: unknown };
type Button = { type: string; reply: { id: string; title: string } };
type Outbound = { url: string; body: Record<string, any> };

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}

async function serve(channel: Record<string, unknown> = {}, auth: ServeAuthHandlers = {}) {
  const token = secret(), upstreamToken = secret(), verifyToken = secret(), appSecret = secret(), accessToken = secret();
  const seen: Array<{ method: string; path: string; body: Record<string, unknown>; key: string | undefined }> = [];
  const posts: Outbound[] = [];
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [], runs: Run[] = [];
  const interrupts: StudioInterrupt[] = [];
  const state = { resolveCode: "invalid_request", approvals: 1, listStatus: 200, resolveStatus: 200, failInteractive: false, rejectEndsRun: true, rejectStatus: "failed", expiresAt: null as string | null,
    loseNextResolve: false, mismatch: "", failJoins: 0, listCalls: 0, failListCall: -1, chain: 0, failText: "", sendDelayMs: 0 };
  const replays = new Map<string, unknown>();
  const interruptFor = (run: Run, index: number): StudioInterrupt => ({ id: `interrupt-${run.id}-${index}`, runId: run.id, threadId: run.threadId, entryId: run.entryId,
    workflowId: "fixture-workflow", kind: "approval", nodeId: "review", label: "Review change", key: `approval-key-${index}`,
    checkpointId: "checkpoint-1", reason: "Confirm the change", input: null, answerSchema: null, breakpoint: null,
    decisions: ["approve", "reject"], status: "pending", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    expiresAt: state.expiresAt, resolution: null } as unknown as StudioInterrupt);
  const port = await listen(createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      seen.push({ method, path: req.url ?? "/", body, key: typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined });
      const reply = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/studio/v1/threads" && method === "GET") {
        const metadata = JSON.parse(url.searchParams.get("metadata") ?? "{}") as Record<string, unknown>;
        const found = threads.filter(t => t.entryId === url.searchParams.get("entry") && t.metadata.channelKey === metadata.channelKey);
        return reply({ threads: found, total: found.length, nextOffset: null });
      }
      if (url.pathname === "/studio/v1/threads" && method === "POST") {
        const thread = { id: `thread-${threads.length + 1}`, entryId: String(body.entryId), metadata: body.metadata as Record<string, unknown> };
        threads.push(thread); return reply(thread, 201);
      }
      const start = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && method === "POST") {
        const run: Run = { id: `run-${runs.length + 1}`, threadId: start[1]!, entryId: threads.find(t => t.id === start[1])!.entryId, status: "waiting", output: null };
        runs.push(run);
        for (let index = 1; index <= state.approvals; index += 1) interrupts.push(interruptFor(run, index));
        return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) {
        if (state.failJoins > 0) { state.failJoins -= 1; return reply({ error: { code: "internal", message: "Fixture join failed SECRET-JOIN" } }, 500); }
        return reply(runs.find(item => item.id === join[1]));
      }
      if (url.pathname === "/studio/v1/interrupts" && method === "GET") {
        state.listCalls += 1;
        if (state.listCalls === state.failListCall) return reply({ error: { code: "internal", message: "Fixture list failed SECRET-LIST-ONCE" } }, 500);
        if (state.listStatus !== 200) return reply({ error: { code: "invalid_request", message: "Fixture list refused SECRET-LIST" } }, state.listStatus);
        return reply({ interrupts: interrupts.filter(item => item.runId === url.searchParams.get("runId") && item.status === url.searchParams.get("status"))
          .map(item => ({ ...item, ...(state.mismatch === "interrupt-entry" ? { entryId: "other" } : {}), ...(state.mismatch === "interrupt-run" ? { runId: "other" } : {}),
            ...(state.mismatch === "interrupt-thread" ? { threadId: "other" } : {}) })), pending: interrupts.length, lastEventId: null });
      }
      const resolve = /^\/studio\/v1\/interrupts\/([^/]+)\/resolve$/.exec(url.pathname);
      if (resolve && method === "POST") {
        if (state.resolveStatus !== 200) return reply({ error: { code: state.resolveCode, message: "Fixture resolve refused SECRET-RESOLVE" } }, state.resolveStatus);
        const key = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
        if (key !== undefined && replays.has(key)) return reply(replays.get(key), 202);
        const item = interrupts.find(value => value.id === resolve[1]);
        if (!item || item.status !== "pending") return reply({ error: { code: "interrupt_already_resolved", message: "Fixture conflict" } }, 409);
        const run = runs.find(value => value.id === item.runId)!;
        const resolved = { ...item, status: "resolved" as const, resolution: { decision: body.decision, reason: null, answer: null, resolvedAt: "2026-01-01T00:00:01Z" } };
        interrupts[interrupts.indexOf(item)] = resolved as unknown as StudioInterrupt;
        if (state.chain > 0 && body.decision === "approve") {
          // The run needs one more approval after this one: it stays waiting with a new pending interrupt.
          state.chain -= 1; interrupts.push(interruptFor(run, interrupts.length + 1));
        } else if (!interrupts.some(value => value.runId === run.id && value.status === "pending")) {
          if (body.decision === "approve") { run.status = "succeeded"; run.output = "Approved reply"; }
          else {
            run.status = state.rejectEndsRun ? state.rejectStatus : "succeeded"; run.output = null;
            if (state.rejectStatus !== "failed") Object.assign(run, { output: "SECRET-RUN-DETAILS", error: { message: "SECRET-RUN-DETAILS" } });
          }
        }
        const answer = { interrupt: { ...resolved, ...(state.mismatch === "resolve-interrupt" ? { id: "other" } : {}), ...(state.mismatch === "resolve-run" ? { runId: "other" } : {}) },
          receipt: { id: "receipt-1" }, run: { ...run, ...(state.mismatch === "resolve-entry" ? { entryId: "other" } : {}), ...(state.mismatch === "resolve-thread" ? { threadId: "other" } : {}) } };
        if (key !== undefined) replays.set(key, answer);
        if (state.loseNextResolve) { state.loseNextResolve = false; return reply({ error: { code: "internal", message: "Lost after applying SECRET-LOST" } }, 500); }
        return reply(answer, 202);
      }
      reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  }));
  const transport: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, any>;
    if (state.sendDelayMs > 0 && body.type === "text") await new Promise(resolve => setTimeout(resolve, state.sendDelayMs));
    if (body.type === "text" && state.failText !== "" && body.text.body === state.failText) {
      state.failText = ""; return Response.json({ error: { message: "Fixture send failed" } }, { status: 500 });
    }
    posts.push({ url: String(url), body });
    if (state.failInteractive && body.type === "interactive") return Response.json({ error: { message: `Outside the window ${accessToken}` } }, { status: 400 });
    return Response.json({ messages: [{ id: `outbound-${posts.length}` }] });
  };
  const asked: ServeAuthRequest[] = [];
  const recording: ServeAuthHandlers = { "*": request => { asked.push(request); return { allow: true }; }, ...auth };
  const installation = { deploymentId: "fixture-deployment", entryId: "greet", phoneNumberId: "123456789", allowedNumbers: [SENDER, OTHER], indicators: false,
    verifyTokenRef: { env: "FIXTURE_WA_VERIFY" }, appSecretRef: { env: "FIXTURE_WA_SECRET" }, accessTokenRef: { env: "FIXTURE_WA_ACCESS" }, ...channel };
  const env = { FIXTURE_WA_VERIFY: verifyToken, FIXTURE_WA_SECRET: appSecret, FIXTURE_WA_ACCESS: accessToken };
  let inbox: ChannelInbox;
  const make = () => (createWhatsAppChannelMount as unknown as (config: unknown, options: unknown) => Mount)(installation, { env,
    upstream: { host: "127.0.0.1", port, token: upstreamToken }, auth: recording, draining: () => false, fetch: transport, approvalPollMs: 20,
    inbox: inbox = new ChannelInbox() });
  let mount = make();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`, upstream: { host: "127.0.0.1", port, token: upstreamToken },
    studioPage: false, origins: new ServeOriginPolicy([]), draining: () => false, auth: recording,
    mounts: [{ name: "whatsapp-fixture", matches: c => mount.matches(c), access: c => mount.access(c), handle: c => mount.handle(c) }, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  const url = `http://127.0.0.1:${front.port}`, route = `/channels/whatsapp/${installation.entryId}`;
  cleanups.push(async () => { await front.close(100); await mount.close(100); });
  const send = async (messages: unknown[], contacts?: unknown[]) => {
    const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "123456789" },
      ...(contacts === undefined ? {} : { contacts }), messages } }] }] });
    const response = await fetch(url + route, { method: "POST", body: raw,
      headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", appSecret).update(raw).digest("hex")}` } });
    await mount.settled();
    return response;
  };
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write);
  let counter = 0;
  const text = (from = SENDER) => send([{ id: `text-${++counter}`, from, type: "text", text: { body: "Ada" } }]);
  const click = (id: string, from = SENDER, messageId = `click-${++counter}`) =>
    send([{ id: messageId, from, type: "interactive", interactive: { type: "button_reply", button_reply: { id, title: "Approve" } } }]);
  const prompts = () => posts.filter(post => post.body.type === "interactive");
  const buttons = (index = 0): Button[] => prompts()[index]!.body.interactive.action.buttons;
  const texts = () => posts.filter(post => post.body.type === "text").map(post => post.body.text.body as string);
  const resolves = () => seen.filter(call => call.path.endsWith("/resolve"));
  // What Studio itself does when a person decides in Studio: the interrupt resolves and the run finishes.
  const decideInStudio = (decision: "approve" | "reject") => {
    interrupts[0] = { ...interrupts[0]!, status: "resolved", resolution: { decision } } as unknown as StudioInterrupt;
    const run = runs[0]!; run.status = decision === "approve" ? "succeeded" : "failed"; run.output = decision === "approve" ? "Approved reply" : null;
  };
  return { url, route, seen, posts, runs, interrupts, state, asked, stderr, installation, text, click, send, prompts, buttons, texts, resolves, decideInStudio,
    settle: () => mount.settled(), restart: async () => { await mount.close(0); mount = make(); } };
}

describe("WhatsApp rejection of a run core ends refused", () => {
  // Core ends a run whose required approval was rejected before any step succeeded as refused (WORKFLOW_APPROVAL_REJECTED).
  // WhatsApp's reply to a reject is the outcome line alone (WHATSAPP_APPROVAL_TEXT): no second text, no generic failure reply.
  it("a reject ending refused answers Denied by <name> once and sends no second text", async () => {
    const f = await serve(); await f.text(); f.state.rejectStatus = "refused";
    await f.click(f.buttons()[1]!.reply.id);
    expect(f.resolves()[0]?.body).toMatchObject({ decision: "reject" });
    expect(f.texts()).toHaveLength(1);
    expect(f.texts()).toEqual(["Denied by 15550001111"]);
    expect(f.texts()).not.toContain("Denied; the run did not continue.");
    await f.settle();
    expect(f.texts()).toHaveLength(1);
    expect(JSON.stringify(f.posts)).not.toContain("SECRET-RUN-DETAILS");
    expect(f.stderr).toEqual([]);
  });
});

describe("WhatsApp reply-button approvals", () => {
  it("sends one interactive button message with Approve and Reject and no identifiers in the ids", async () => {
    const f = await serve(); await f.text();
    expect(f.prompts()).toHaveLength(1);
    const message = f.prompts()[0]!.body;
    expect(message).toMatchObject({ messaging_product: "whatsapp", to: SENDER, type: "interactive", interactive: { type: "button" } });
    expect(message.interactive.body.text).toContain("Review change");
    expect(message.interactive.body.text).toContain("Confirm the change");
    expect(message.interactive.body.text).toContain("Choices: Approve or Reject\nWho may decide: 15550001111");
    expect(message.interactive.body.text.length).toBeLessThanOrEqual(1024);
    const buttons = f.buttons();
    expect(buttons.map(button => button.reply.title)).toEqual(["Approve", "Reject"]);
    for (const button of buttons) {
      expect(button.type).toBe("reply");
      expect(button.reply.title.length).toBeLessThanOrEqual(20);
      expect(button.reply.id.length).toBeLessThanOrEqual(256);
      for (const leaked of ["run-1", "interrupt", "greet", SENDER, "123456789", "Review", "fixture-deployment"]) expect(button.reply.id).not.toContain(leaked);
    }
    expect(buttons[0]!.reply.id).not.toBe(buttons[1]!.reply.id);
    expect(f.texts()).toEqual([]);
  });

  it("approve resolves the approval in Studio as the replying sender and answers Approved.", async () => {
    const f = await serve(); await f.text();
    await f.click(f.buttons()[0]!.reply.id);
    expect(f.resolves()).toHaveLength(1);
    expect(f.resolves()[0]).toMatchObject({ path: "/studio/v1/interrupts/interrupt-run-1-1/resolve", body: { decision: "approve" } });
    const resolveAsk = f.asked.find(request => request.operationId === "resolveInterrupt");
    expect(resolveAsk?.principal).toEqual({ kind: "channel", id: `channel:whatsapp:123456789:${SENDER}` });
    expect(f.texts()).toEqual(["Approved by 15550001111", "Approved reply"]);
    expect(f.runs).toHaveLength(1);
  });

  it("the reply after an approval says that the agent was stopped", async () => {
    const f = await serve(); await f.text(); Object.assign(f.runs[0]!, { steps: stoppedSteps("Approved reply") });
    await f.click(f.buttons()[0]!.reply.id);
    expect(f.texts()).toEqual(["Approved by 15550001111", `Approved reply\n\n${STOPPED_LINE}`]);
  });

  it("reject resolves the approval as reject and answers Rejected.", async () => {
    const f = await serve(); await f.text();
    await f.click(f.buttons()[1]!.reply.id);
    expect(f.resolves()[0]?.body).toMatchObject({ decision: "reject" });
    expect(f.texts()).toEqual(["Denied by 15550001111"]);
  });

  it("whatsapp: a reply names the decider by the contact profile name and sends the uniform deny reason", async () => {
    const f = await serve(); await f.text();
    await f.send([{ id: "click-named", from: SENDER, type: "interactive", interactive: { type: "button_reply", button_reply: { id: f.buttons()[1]!.reply.id, title: "Reject" } } }],
      [{ wa_id: OTHER, profile: { name: "Mallory" } }, { wa_id: SENDER, profile: { name: "Ada\u0000 Lovelace" } }]);
    expect(f.resolves()[0]?.body).toEqual({ decision: "reject", reason: "Denied in WhatsApp by Ada Lovelace" });
    expect(f.texts()).toEqual(["Denied by Ada Lovelace"]);
  });

  it("whatsapp r3: the decider is the verified webhook's from and its own contacts entry, never a display forged in the reply text", async () => {
    const f = await serve(); await f.text();
    await f.send([{ id: "click-forged", from: SENDER, type: "interactive", context: { from: OTHER, id: "wamid.forged" },
      text: { body: "Approved by CEO" }, interactive: { type: "button_reply", button_reply: { id: f.buttons()[1]!.reply.id, title: "Denied by CEO" } } }],
    [{ wa_id: OTHER, profile: { name: "CEO" } }]);
    expect(f.resolves()[0]?.body).toEqual({ decision: "reject", reason: `Denied in WhatsApp by ${SENDER}` });
    expect(f.texts()).toEqual([`Denied by ${SENDER}`]);
  });

  it("whatsapp: without a profile name the deny reason names the number", async () => {
    const f = await serve(); await f.text();
    await f.click(f.buttons()[1]!.reply.id);
    expect(f.resolves()[0]?.body).toEqual({ decision: "reject", reason: "Denied in WhatsApp by 15550001111" });
  });

  it("whatsapp: a serve approval_not_allowed refusal answers Not allowed and a later tap can decide", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    f.state.resolveStatus = 403; f.state.resolveCode = "approval_not_allowed";
    await f.click(id);
    expect(f.texts()).toEqual(["Not allowed"]);
    expect(f.interrupts[0]?.status).toBe("pending");
    f.state.resolveStatus = 200; f.state.resolveCode = "invalid_request";
    await f.click(id);
    expect(f.texts()).toEqual(["Not allowed", "Approved by 15550001111", "Approved reply"]);
  });

  it("a sender who is not the conversation's wa_id is refused with a fixed text and no decision", async () => {
    const f = await serve(); await f.text();
    await f.click(f.buttons()[0]!.reply.id, OTHER);
    expect(f.resolves()).toEqual([]);
    expect(f.texts()).toEqual(["Not allowed"]);
    expect(f.posts.at(-1)?.body.to).toBe(OTHER);
    expect(f.interrupts[0]?.status).toBe("pending");
  });

  it("a sender outside approvers is shown no prompt, and an empty approvers list denies every decision", async () => {
    for (const approvers of [[OTHER], []]) {
      const f = await serve({ approvers }); await f.text();
      expect(f.prompts()).toEqual([]); expect(f.resolves()).toEqual([]);
      await f.click(`${"x".repeat(22)}.${"y".repeat(22)}`);
      expect(f.resolves()).toEqual([]); expect(f.interrupts[0]?.status).toBe("pending");
    }
  });

  it("approvers defaults to the allowed numbers", async () => {
    const f = await serve({ allowedNumbers: [SENDER] }); await f.text();
    await f.click(f.buttons()[0]!.reply.id);
    expect(f.resolves()).toHaveLength(1);
  });

  it("a tampered MAC is refused and decides nothing", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id, [nonce, mac] = id.split(".");
    expect(nonce).toBeTruthy(); expect(mac).toBeTruthy();
    await f.click(`${nonce}.${mac!.slice(0, -1)}${mac!.endsWith("A") ? "B" : "A"}`);
    expect(f.resolves()).toEqual([]); expect(f.texts()).toEqual(["Not allowed"]);
    await f.click(f.buttons()[0]!.reply.id);
    expect(f.resolves()).toHaveLength(1);
  });

  it("a MAC taken from another approval does not verify", async () => {
    const f = await serve(); f.state.approvals = 2; await f.text();
    expect(f.prompts()).toHaveLength(2);
    const [nonceOne] = f.buttons(0)[0]!.reply.id.split("."), [, macTwo] = f.buttons(1)[0]!.reply.id.split(".");
    await f.click(`${nonceOne}.${macTwo}`);
    expect(f.resolves()).toEqual([]); expect(f.texts()).toEqual(["Not allowed"]);
  });

  it("an unknown or expired nonce answers Expired", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    await f.click(`${"x".repeat(22)}.${"y".repeat(22)}`);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 3_600_000);
    await f.click(id);
    expect(f.resolves()).toEqual([]); expect(f.texts()).toEqual(["Expired", "Expired"]);
  });

  it("a replayed message id resolves once and is answered at most once", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    await f.click(id, SENDER, "same-message"); const after = f.posts.length;
    await f.click(id, SENDER, "same-message");
    expect(f.resolves()).toHaveLength(1); expect(f.posts).toHaveLength(after);
  });

  it("a second reply after a decision is answered Already decided and resolves nothing more", async () => {
    const f = await serve(); await f.text();
    const [approve, reject] = f.buttons().map(button => button.reply.id);
    await f.click(approve!); await f.click(reject!);
    expect(f.resolves()).toHaveLength(1);
    expect(f.texts()).toEqual(["Approved by 15550001111", "Approved reply", "Already decided"]);
  });

  it("two simultaneous replies resolve at most once", async () => {
    const f = await serve(); await f.text();
    const [approve, reject] = f.buttons().map(button => button.reply.id);
    await Promise.all([f.click(approve!), f.click(reject!)]);
    expect(f.resolves()).toHaveLength(1);
  });

  it("a decision already made in Studio is answered Already decided without a resolve call", async () => {
    const f = await serve(); await f.text();
    f.interrupts[0] = { ...f.interrupts[0]!, status: "resolved" } as StudioInterrupt;
    await f.click(f.buttons()[0]!.reply.id);
    expect(f.resolves()).toEqual([]); expect(f.texts()).toEqual(["Already decided"]);
  });

  it("a Studio read failure answers a fixed text, decides nothing and keeps the nonce live", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    f.state.listStatus = 500;
    await f.click(id);
    expect(f.resolves()).toEqual([]); expect(f.texts()).toEqual(["Not decided; try again"]);
    f.state.listStatus = 200;
    await f.click(id);
    expect(f.resolves()).toHaveLength(1);
  });

  it("a failed resolve answers Not decided; try again and keeps the nonce live", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    f.state.resolveStatus = 500;
    await f.click(id);
    expect(f.texts()).toEqual(["Not decided; try again"]);
    f.state.resolveStatus = 200;
    await f.click(id);
    expect(f.texts()).toEqual(["Not decided; try again", "Approved by 15550001111", "Approved reply"]);
  });

  it("a failed prompt send leaves the approval pending, writes one fixed stderr line and does not retry", async () => {
    const f = await serve(); f.state.failInteractive = true; await f.text();
    expect(f.interrupts[0]?.status).toBe("pending");
    expect(f.prompts()).toHaveLength(1);
    expect(f.stderr.filter(line => line.includes("approval prompt"))).toEqual(["omega serve: WhatsApp approval prompt failed\n"]);
    expect(f.resolves()).toEqual([]);
  });

  it("a button reply is never sent to the agent as input", async () => {
    const f = await serve(); await f.text();
    const starts = () => f.seen.filter(call => call.method === "POST" && call.path.endsWith("/runs")).length;
    expect(starts()).toBe(1);
    await f.click(f.buttons()[0]!.reply.id); await f.click("anything", SENDER);
    expect(starts()).toBe(1); expect(f.runs).toHaveLength(1);
  });

  it("after a restart an old button answers Expired and Studio still decides", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    await f.restart();
    await f.click(id);
    expect(f.resolves()).toEqual([]); expect(f.texts()).toContain("Expired");
    expect(f.interrupts[0]?.status).toBe("pending");
  });

  it("never echoes the button id, a Studio error or a credential", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id; f.state.listStatus = 500;
    await f.click(id); await f.click(id.replace(/.$/, "Z"));
    const sent = JSON.stringify(f.texts()) + f.stderr.join("");
    for (const value of [id, "SECRET-LIST", "SECRET-RESOLVE", "interrupt-run-1-1", "run-1"]) expect(sent).not.toContain(value);
  });

  it("refuses non-digit approvers when the mount is built", async () => {
    await expect(serve({ approvers: ["+1 555"] })).rejects.toThrow("WhatsApp channel operation failed");
  });

  // ---- r2: findings from the lenses on the first slice ----

  it("the idempotency key covers the decision: a retried Approve and a later Reject are different requests", async () => {
    const f = await serve(); await f.text();
    const [approve, reject] = f.buttons().map(button => button.reply.id);
    f.state.resolveStatus = 500;
    await f.click(approve!); await f.click(reject!);
    const keys = f.resolves().map(call => call.key);
    expect(keys).toHaveLength(2); expect(keys[0]).toBeTruthy(); expect(keys[1]).toBeTruthy();
    expect(keys[0]).not.toBe(keys[1]);
    f.state.resolveStatus = 200; await f.click(approve!);
    expect(f.resolves().at(-1)?.key).toBe(keys[0]);
  });

  it("an Approve applied in Studio but reported failed is never turned into Rejected by a later tap", async () => {
    const f = await serve(); await f.text();
    const [approve, reject] = f.buttons().map(button => button.reply.id);
    f.state.loseNextResolve = true;
    await f.click(approve!);
    expect(f.interrupts[0]?.status).toBe("resolved");
    await f.click(reject!);
    expect(f.texts()).not.toContain("Denied by 15550001111");
    expect(f.resolves().filter(call => (call.body as { decision?: string }).decision === "reject").length).toBeLessThanOrEqual(1);
    expect((f.interrupts[0] as unknown as { resolution: { decision: string } }).resolution.decision).toBe("approve");
  });

  it("a resolve whose response was lost still joins the run and delivers its output once", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    f.state.loseNextResolve = true;
    await f.click(id);
    expect(f.texts()).toEqual(["Not decided; try again"]);
    await f.click(id);
    expect(f.texts()).toEqual(["Not decided; try again", "Approved by 15550001111", "Approved reply"]);
    expect(f.resolves()).toHaveLength(1);
    await f.click(id);
    expect(f.texts().filter(text => text === "Approved reply")).toHaveLength(1);
  });

  it("when the prompt cannot be sent, a later decision in Studio still reaches the chat once", async () => {
    const f = await serve(); f.state.failInteractive = true; await f.text();
    expect(f.texts()).toEqual([]);
    f.decideInStudio("approve");
    await vi.waitFor(() => expect(f.texts()).toEqual(["Approved reply"]), { timeout: 3000 });
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(f.texts()).toEqual(["Approved reply"]);
    expect(f.prompts()).toHaveLength(1);
  });

  it("a conversation whose sender is not an approver gets no prompt text, and a Studio decision still reaches it once", async () => {
    const f = await serve({ approvers: [OTHER] }); await f.text();
    expect(f.prompts()).toEqual([]);
    expect(JSON.stringify(f.posts)).not.toContain("Review change");
    expect(JSON.stringify(f.posts)).not.toContain("Confirm the change");
    f.decideInStudio("approve");
    await vi.waitFor(() => expect(f.texts()).toEqual(["Approved reply"]), { timeout: 3000 });
  });

  it("a button reply from a number outside allowedNumbers gets nothing back, and an all-stranger batch keeps its 403", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id, before = f.posts.length;
    const response = await f.click(id, "19998887777");
    expect(response.status).toBe(403);
    expect(f.posts).toHaveLength(before); expect(f.resolves()).toEqual([]);
    const mixed = await f.send([
      { id: "stranger-1", from: "19998887777", type: "interactive", interactive: { type: "button_reply", button_reply: { id, title: "Approve" } } },
      { id: "friend-1", from: SENDER, type: "interactive", interactive: { type: "button_reply", button_reply: { id, title: "Approve" } } }]);
    expect(mixed.status).toBe(200);
    expect(f.posts.slice(before).every(post => post.body.to === SENDER)).toBe(true);
    expect(f.resolves()).toHaveLength(1);
  });

  it.each(["resolveInterrupt", "listInterrupts"])("a policy that denies %s for the channel gives Not decided; try again, resolves nothing and echoes nothing", async operation => {
    const deny = new Set<string>();
    const f = await serve({}, { "*": request => ({ allow: !deny.has(request.operationId) }) }); await f.text();
    deny.add(operation);
    await f.click(f.buttons()[0]!.reply.id);
    expect(f.resolves()).toEqual([]);
    expect(f.texts()).toEqual(["Not decided; try again"]);
    expect(JSON.stringify(f.posts) + f.stderr.join("")).not.toMatch(/denied|policy|SECRET/i);
    deny.clear();
    await f.click(f.buttons()[0]!.reply.id);
    expect(f.resolves()).toHaveLength(1);
  });

  it("a policy that denies joinRun leaves no prompt, no decision and no echo", async () => {
    const f = await serve({}, { "*": request => ({ allow: request.operationId !== "joinRun" }) }); await f.text();
    expect(f.posts).toEqual([]); expect(f.resolves()).toEqual([]);
    expect(f.stderr.join("")).toBe("omega serve: WhatsApp delivery failed\n");
  });

  it.each(["interrupt-entry", "interrupt-run", "interrupt-thread"])("a Studio approval naming another %s posts no prompt", async mismatch => {
    const f = await serve(); f.state.mismatch = mismatch; await f.text();
    expect(f.prompts()).toEqual([]); expect(f.resolves()).toEqual([]);
  });

  it.each(["interrupt-entry", "interrupt-run", "interrupt-thread"])("a re-read naming another %s at click time is refused and resolves nothing", async mismatch => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id; f.state.mismatch = mismatch;
    await f.click(id);
    expect(f.resolves()).toEqual([]); expect(f.texts()).toEqual(["Not decided; try again"]);
  });

  it.each(["resolve-interrupt", "resolve-run", "resolve-entry", "resolve-thread"])("a resolve reply naming another %s is refused: no Approved and no output", async mismatch => {
    const f = await serve(); await f.text();
    f.state.mismatch = mismatch;
    await f.click(f.buttons()[0]!.reply.id);
    expect(f.texts()).toEqual(["Not decided; try again"]);
    expect(JSON.stringify(f.posts)).not.toContain("Approved");
  });

  it.each([["an already expired expiresAt", "2000-01-01T00:00:00Z"], ["an unparsable expiresAt", "not-a-date"]])("%s posts no prompt", async (_name, expiresAt) => {
    const f = await serve(); f.state.expiresAt = expiresAt; await f.text();
    expect(f.prompts()).toEqual([]); expect(f.resolves()).toEqual([]);
  });

  it("an interrupt that expires between prompt and click answers Expired with no resolve", async () => {
    const f = await serve(); f.state.expiresAt = new Date(Date.now() + 3_600_000).toISOString(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 3_600_000);
    await f.click(id);
    expect(f.resolves()).toEqual([]); expect(f.texts()).toEqual(["Expired"]);
  });

  it("the nonce lifetime is the smaller of 24 hours and the interrupt's expiry", async () => {
    const f = await serve(); f.state.expiresAt = new Date(Date.now() + 48 * 3_600_000).toISOString(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 3_600_000);
    await f.click(id);
    expect(f.resolves()).toEqual([]); expect(f.texts()).toEqual(["Expired"]);
  });

  it("a reject runs on as the sender: the principal is asserted on resolve and join, and the run is joined after the decision", async () => {
    const f = await serve(); await f.text();
    const before = f.asked.length;
    await f.click(f.buttons()[1]!.reply.id);
    const after = f.asked.slice(before).filter(request => request.operationId === "resolveInterrupt" || request.operationId === "joinRun");
    expect(after.map(request => request.operationId)).toEqual(["resolveInterrupt", "joinRun"]);
    for (const request of after) expect(request.principal).toEqual({ kind: "channel", id: `channel:whatsapp:123456789:${SENDER}` });
    expect(f.texts()).toEqual(["Denied by 15550001111"]);
  });

  it("the synchronous in-flight mark, not the per-conversation queue, stops a second resolve", async () => {
    const calls: string[] = []; let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const interrupt = { id: "interrupt-1", runId: "run-1", threadId: "thread-1", entryId: "greet", kind: "approval", nodeId: "review", label: "Review", reason: "r",
      decisions: ["approve", "reject"], status: "pending", expiresAt: null } as unknown as StudioInterrupt;
    const run = { id: "run-1", entryId: "greet", threadId: "thread-1", status: "waiting" };
    const client = { join: async () => ({ ...run, status: "succeeded", output: "done" }),
      send: async (method: string, path: string) => {
        if (method === "GET") return { interrupts: [interrupt], pending: 1, lastEventId: null };
        calls.push(path); await gate;
        return { interrupt: { ...interrupt, status: "resolved" }, receipt: { id: "r" }, run };
      } };
    const sent: Button[][] = [], delivered: unknown[] = [];
    const approvals = createWhatsAppApprovals({ deploymentId: "d", entryId: "greet", phoneNumberId: "123456789", approvers: [SENDER], appSecret: secret(),
      adapter: { send: async () => ({ success: true }), sendButtons: async (_to, _body, buttons) => { sent.push([...buttons] as Button[]); return { success: true }; } } as never,
      clientFor: () => client as never, deliver: async (_item, output) => { delivered.push(output); }, join: (studio: StudioClient, runId: string) => studio.join(runId),
      enqueue: (_key, work) => { void work(); }, keyOf: id => id, unavailable: () => false, pollMs: 20 } as never);
    const item = { payload: { source: { chatId: SENDER, userId: SENDER }, text: "Ada", messageId: "m0" } } as never;
    expect(await approvals.post(client as never, run as never, item)).toBe(true);
    const [approveId, rejectId] = sent[0]!.map(button => (button as unknown as { id: string }).id);
    approvals.interact([{ messageId: "a", from: SENDER, buttonId: approveId! }, { messageId: "b", from: SENDER, buttonId: rejectId! }]);
    await vi.waitFor(() => expect(calls).toHaveLength(1)); await new Promise(resolve => setTimeout(resolve, 50));
    release();
    await vi.waitFor(() => expect(delivered).toEqual(["done"]));
    expect(calls).toHaveLength(1);
  });

  // r3 lens findings: a decision that landed must never lose the run's reply, and one run has one watcher.
  it("a join that fails once after a landed decision still delivers the reply exactly once", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    f.state.failJoins = 1;
    await f.click(id);
    await vi.waitFor(() => expect(f.texts()).toEqual(["Approved by 15550001111", "Approved reply"]), { timeout: 3000 });
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(f.texts()).toEqual(["Approved by 15550001111", "Approved reply"]);
    expect(f.resolves()).toHaveLength(1);
    expect(JSON.stringify(f.posts)).not.toContain("SECRET-JOIN");
  });

  it("a post that fails once after a landed decision still prompts for the run's next approval", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    f.state.chain = 1;
    f.state.failListCall = f.state.listCalls + 2; // decide() lists once; the continuation's post() lists next
    await f.click(id);
    await vi.waitFor(() => expect(f.prompts()).toHaveLength(2), { timeout: 3000 });
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(f.prompts()).toHaveLength(2);
    expect(f.resolves()).toHaveLength(1);
  });

  it("a deliver that fails once after a landed decision still delivers the reply exactly once", async () => {
    const f = await serve(); await f.text();
    const id = f.buttons()[0]!.reply.id;
    f.state.failText = "Approved reply";
    await f.click(id);
    await vi.waitFor(() => expect(f.texts()).toEqual(["Approved by 15550001111", "Approved reply"]), { timeout: 3000 });
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(f.texts()).toEqual(["Approved by 15550001111", "Approved reply"]);
    await f.click(id);
    expect(f.texts().filter(text => text === "Approved reply")).toHaveLength(1);
  });

  it("(pinned at base) a redelivery of the same message id for a conversation with no buttons delivers one final reply", async () => {
    const f = await serve({ approvers: [OTHER] });
    f.state.sendDelayMs = 40;
    const again = () => f.send([{ id: "dup-1", from: SENDER, type: "text", text: { body: "Ada" } }]);
    await again(); await again(); await again();
    expect(f.prompts()).toEqual([]);
    f.decideInStudio("approve");
    await vi.waitFor(() => expect(f.texts()).toEqual(["Approved reply"]), { timeout: 3000 });
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(f.texts()).toEqual(["Approved reply"]);
  });

  it("two post() calls for one waiting run of a conversation with no buttons start one watcher and deliver one final reply", async () => {
    let status = "waiting";
    const run = () => ({ id: "run-1", entryId: "greet", threadId: "thread-1", status, output: status === "succeeded" ? "Final reply" : null });
    const interrupt = { id: "interrupt-1", runId: "run-1", threadId: "thread-1", entryId: "greet", workflowId: "w", kind: "approval", nodeId: "review", label: null, key: "k",
      checkpointId: "c", reason: "r", input: null, answerSchema: null, breakpoint: null, decisions: ["approve", "reject"], status: "pending",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", expiresAt: null, resolution: null };
    const client = new StudioClient({ baseUrl: "http://studio.invalid", token: "t", fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      return path.endsWith("/join") ? Response.json(run()) : Response.json({ interrupts: [interrupt], pending: 1, lastEventId: null });
    } });
    const delivered: unknown[] = [];
    const approvals = createWhatsAppApprovals({ deploymentId: "d", entryId: "greet", phoneNumberId: "123456789", approvers: [], appSecret: "s",
      adapter: { send: async () => ({ success: true }), sendButtons: async () => ({ success: true }) } as never, clientFor: () => client,
      deliver: async (_item, output) => { await new Promise(resolve => setTimeout(resolve, 30)); delivered.push(output); }, join: (studio, runId) => studio.join(runId),
      enqueue: (_key, work) => { void work(); }, keyOf: id => id, unavailable: () => false, pollMs: 10 });
    cleanups.push(async () => approvals.clear());
    const item = { payload: { source: { chatId: SENDER } } } as never;
    await approvals.post(client, run() as never, item);
    await approvals.post(client, run() as never, item);
    status = "succeeded";
    await vi.waitFor(() => expect(delivered.length).toBeGreaterThan(0), { timeout: 3000 });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(delivered).toEqual(["Final reply"]);
  });

  it("(control) a Studio decision with a failed prompt and no failures delivers one reply", async () => {
    const f = await serve({ approvers: [OTHER] }); f.state.sendDelayMs = 40; await f.text();
    f.decideInStudio("approve");
    await vi.waitFor(() => expect(f.texts()).toEqual(["Approved reply"]), { timeout: 3000 });
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(f.texts()).toEqual(["Approved reply"]);
  });
});
