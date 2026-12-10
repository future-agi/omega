import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { ChannelInbox } from "./channel-inbox.js";
import { createGmailChannelMount, resolveGmailChannel, type GmailChannelConfig } from "./channels-gmail.js";
import { SERVE_MOUNTS } from "./index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const secret = () => randomBytes(32).toString("hex");
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "gmail-fixture", alg: "RS256", use: "sig" };
const encode = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
// Not global: a /g regex keeps lastIndex between test()/exec() calls, so a negative check could skip a real code.
const CODE = /(?<![A-Za-z0-9])[A-Z2-7]{4}(?:-[A-Z2-7]{4}){7}(?![A-Za-z0-9])/;
const codesIn = (text: string) => [...text.matchAll(new RegExp(CODE.source, "g"))].map(match => match[0]);
/** Text as a code compares: upper case, base32 characters only, so no separator, case or quoting hides a code. */
const normal = (text: string) => text.toUpperCase().replace(/[^A-Z2-7]/g, "");
const ADDRESS = "agent@example.test", THREAD = "gmail-thread", BOSS = "boss@example.test", LEAD = "lead@trusted.example";
// The fixed texts the mount sends; none of them carries a code or echoes the message that caused it.
const REFUSED = "This approval code was not accepted.";
const LOCKED = "Too many wrong approval codes: email approval for this action is locked. Decide it in Studio.";
const RETRY = "The decision could not be applied. Reply again with the same first line.";
const STUDIO_ONLY = "This run is waiting for approval in Studio.";
const waitingFor = (count: number) => `This run is waiting for approval by ${count} approver(s).`;
const base = (): GmailChannelConfig => ({ deploymentId: "fixture-deployment", entryId: "greet", address: ADDRESS,
  pushAudience: "https://deployment.example/channels/gmail/greet", pushServiceAccount: "push@fixture.iam.gserviceaccount.com",
  allowedSenders: ["ada@example.test", "@trusted.example"], clientIdRef: { env: "FIXTURE_GMAIL_CLIENT_ID" },
  clientSecretRef: { env: "FIXTURE_GMAIL_CLIENT_SECRET" }, refreshTokenRef: { env: "FIXTURE_GMAIL_REFRESH_TOKEN" } });
function authorization() {
  const c = base(), value = `${encode({ alg: "RS256", kid: "gmail-fixture" })}.${encode({ iss: "https://accounts.google.com", aud: c.pushAudience,
    email: c.pushServiceAccount, email_verified: true, exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `Bearer ${value}.${sign("RSA-SHA256", Buffer.from(value), privateKey).toString("base64url")}`;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
type Run = { id: string; threadId: string; entryId: string; status: string; output: unknown; input: unknown };
type Mail = { threadId: string; to: string; subject: string; inReplyTo: string; head: string; text: string; raw: string };
/** One sent mail. It must be a single text/plain part in strict base64 with no Cc, Bcc or Reply-To, so `text` is all it says. */
const mailOf = (sent: { threadId: string; raw: string }): Mail => {
  const raw = Buffer.from(sent.raw, "base64url").toString("utf8"), split = raw.indexOf("\r\n\r\n");
  expect(split).toBeGreaterThan(0);
  const head = raw.slice(0, split), body = raw.slice(split + 4);
  const header = (name: string) => head.split("\r\n").find(line => line.toLowerCase().startsWith(`${name.toLowerCase()}: `))?.slice(name.length + 2) ?? "";
  // Lens #5993: only these header names, and no folded continuation line, so a second recipient cannot hide in a folded To.
  const allowedHeaders = ["from", "to", "subject", "in-reply-to", "references", "mime-version", "content-type", "content-transfer-encoding", "date", "message-id"];
  const names = head.split("\r\n").map(line => /^([A-Za-z-]+): /.exec(line)?.[1]?.toLowerCase());
  expect(new Set(names).size).toBe(names.length); // A repeated header (a second To) cannot hide behind the first one (lens #6345 P2-3).
  for (const line of head.split("\r\n")) {
    expect(line).not.toMatch(/^[ \t]/);
    expect(line).not.toMatch(/[\r\n]/); // A bare LF inside a line is not a header boundary we accept.
    expect(allowedHeaders).toContain(/^([A-Za-z-]+): /.exec(line)?.[1]?.toLowerCase() ?? `not a header: ${line}`);
  }
  expect(header("MIME-Version")).toBe("1.0");
  expect(header("Content-Type")).toBe("text/plain; charset=UTF-8"); expect(header("Content-Transfer-Encoding")).toBe("base64");
  expect(head).not.toMatch(/^(?:Cc|Bcc|Reply-To):/im);
  // Node's base64 decoder drops characters it does not know; require strict base64 that round-trips exactly.
  const compact = body.replace(/\r\n/g, "");
  expect(compact).toMatch(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
  const text = Buffer.from(compact, "base64").toString("utf8");
  expect(Buffer.from(text, "utf8").toString("base64")).toBe(compact);
  return { threadId: sent.threadId, to: header("To"), subject: header("Subject"), inReplyTo: header("In-Reply-To"), head, text, raw };
};

interface Options {
  /** `allowedApprovers`; null leaves it out of the config. Defaults to one exact approver. */
  readonly approvers?: readonly string[] | null;
  readonly overrides?: Partial<GmailChannelConfig>; readonly auth?: ServeAuthHandlers; readonly inbox?: ChannelInbox;
  readonly reason?: string; readonly expiresInMs?: number; readonly parallel?: boolean;
  /** A literal expiresAt for each new interrupt, overriding expiresInMs. */
  readonly expiresAt?: string;
}
async function serve(options: Options = {}) {
  let inbox = options.inbox;
  const token = secret(), upstreamToken = secret(), clientId = secret(), clientSecret = secret(), refreshToken = secret(), accessToken = secret();
  const threads: Array<{ id: string; entryId: string; metadata: Record<string, unknown> }> = [], runs: Run[] = [];
  const interrupts: StudioInterrupt[] = [], held: Array<() => void> = [];
  const seen: Array<{ path: string; method: string; body: Record<string, unknown>; key?: string | undefined; prefer?: string | undefined }> = [];
  const sent: Array<{ threadId: string; raw: string }> = [];
  // pause: a new run stops at an approval; after: the run's state once its approval is resolved; failResolve: 5xx answers left.
  const state = { pause: true, holdResolve: false, after: "succeeded" as "succeeded" | "failed" | "refused" | "cancelled", historyId: 100, draining: false, stopped: false,
    failResolve: 0, failSend: 0, pushes: 0, resolveAs: undefined as "approve" | "reject" | undefined, refuseApprover: "" };
  const upstream = createServer((req, res) => {
    void (async () => {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const url = new URL(req.url ?? "/", "http://fixture.invalid"), method = req.method ?? "GET";
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      seen.push({ path: req.url ?? "/", method, body, key: typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined,
        prefer: req.headers.prefer });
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
        const run: Run = { id: `run-${runs.length + 1}`, threadId: start[1]!, entryId: String(body.entry), status: state.pause ? "waiting" : "succeeded",
          output: state.pause ? null : `Plain reply ${runs.length + 1}`, input: body.input };
        runs.push(run);
        if (state.pause) for (const suffix of options.parallel ? ["", "-b"] : [""]) interrupts.push({ id: `interrupt-${runs.length}${suffix}`, runId: run.id, threadId: run.threadId, entryId: run.entryId,
          workflowId: "fixture-workflow", kind: "approval", nodeId: "review", label: "Review change", key: "approval-key",
          checkpointId: "checkpoint-1", reason: options.reason ?? "Confirm the change", input: null, answerSchema: null, breakpoint: null,
          decisions: ["approve", "reject"], status: "pending", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
          expiresAt: options.expiresAt ?? (options.expiresInMs === undefined ? null : new Date(Date.now() + options.expiresInMs).toISOString()), resolution: null });
        return reply(run, 202);
      }
      const join = /^\/studio\/v1\/runs\/([^/]+)\/join$/.exec(url.pathname);
      if (join) return reply(runs.find(item => item.id === join[1]));
      if (url.pathname === "/studio/v1/interrupts") {
        return reply({ interrupts: interrupts.filter(item => item.runId === url.searchParams.get("runId") && item.status === url.searchParams.get("status")),
          pending: interrupts.length, lastEventId: null });
      }
      const resolve = /^\/studio\/v1\/interrupts\/([^/]+)\/resolve$/.exec(url.pathname);
      if (resolve && method === "POST") {
        if (state.failResolve > 0) { state.failResolve -= 1; return reply({ error: { code: "internal", message: "Fixture outage" } }, 503); }
        const item = interrupts.find(value => value.id === resolve[1]);
        if (!item || item.status !== "pending") return reply({ error: { code: "interrupt_already_resolved", message: "Fixture conflict" } }, 409);
        if (state.refuseApprover !== "" && String(body.reason ?? "").includes(state.refuseApprover)) {
          return reply({ error: { code: "approval_not_allowed", message: "Fixture approvers refusal" } }, 403);
        }
        const run = runs.find(value => value.id === item.runId)!;
        const answer = () => {
          // resolveAs: Studio records another decision than the one asked for (as a replayed or competing resolve would).
          const decision = state.resolveAs ?? body.decision as "approve" | "reject";
          const resolved = { ...item, status: "resolved" as const, resolution: { decision, reason: null, answer: null, actor: "fixture",
            resolvedAt: "2026-01-01T00:00:01Z", receiptId: "receipt-1" } };
          interrupts[interrupts.indexOf(item)] = resolved;
          // A run with another pending approval keeps waiting until that one is decided too.
          if (interrupts.some(value => value.runId === run.id && value.status === "pending")) { reply({ interrupt: resolved, receipt: { id: "receipt-1" }, run }, 202); return; }
          run.status = state.after;
          run.output = state.after === "succeeded" ? (decision === "approve" ? "Approved reply" : "Rejected reply") : "private Studio error";
          reply({ interrupt: resolved, receipt: { id: "receipt-1" }, run }, 202);
        };
        if (state.holdResolve) held.push(answer); else answer();
        return;
      }
      return reply({ error: { code: "not_found", message: "Fixture route not found" } }, 404);
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  const studio = await listen(upstream);
  const records: Array<{ historyId: string; id: string }> = [], messages: Record<string, unknown> = {};
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/oauth2/v3/certs") return Response.json({ keys: [jwk] }, { headers: { "cache-control": "max-age=3600" } });
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: accessToken, expires_in: 3600 });
    if (url.pathname.endsWith("/history")) {
      const cursor = BigInt(url.searchParams.get("startHistoryId")!);
      return Response.json({ historyId: String(state.historyId), history: records.filter(record => BigInt(record.historyId) > cursor)
        .map(record => ({ messagesAdded: [{ message: { id: record.id } }] })) });
    }
    if (url.pathname.endsWith("/messages/send")) {
      if (state.failSend > 0) { state.failSend -= 1; return Response.json({ error: "Fixture outage" }, { status: 503 }); }
      // Gmail files a message sent without a threadId in a new thread of its own.
      const body = JSON.parse(String(init?.body)) as { threadId?: string; raw: string };
      const threadId = body.threadId ?? `approver-thread-${sent.length + 1}`;
      sent.push({ threadId, raw: body.raw }); return Response.json({ id: `sent-${sent.length}`, threadId, labelIds: ["SENT"] });
    }
    const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
    if (messages[id]) return Response.json(messages[id]);
    throw new Error("Unexpected fixture Google URL");
  };
  const installation = { ...base(), ...(options.approvers === null ? {} : { allowedApprovers: options.approvers ?? [BOSS] }), ...options.overrides };
  const env = { FIXTURE_GMAIL_CLIENT_ID: clientId, FIXTURE_GMAIL_CLIENT_SECRET: clientSecret, FIXTURE_GMAIL_REFRESH_TOKEN: refreshToken };
  const createMount = () => createGmailChannelMount(installation, { env, fetch: transport, ...(options.auth === undefined ? {} : { auth: options.auth }),
    ...(inbox === undefined ? {} : { inbox }), upstream: { host: "127.0.0.1", port: Number(new URL(studio).port), token: upstreamToken },
    draining: () => state.draining, stopped: () => state.stopped });
  let mount = createMount();
  const openFront = () => startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: Number(new URL(studio).port), token: upstreamToken }, studioPage: false,
    origins: new ServeOriginPolicy(["https://allowed.example"]), draining: () => state.draining, mounts: [mount, ...SERVE_MOUNTS],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }) });
  let front = await openFront();
  const release = () => { state.holdResolve = false; for (const answer of held.splice(0)) answer(); };
  cleanups.push(async () => { release(); await mount.close(100); await front.close(100); });
  const settle = async () => { await mount.settled(); await mount.settled(); };
  const notify = async () => {
    // Each push has its own Pub/Sub message id; bump state.historyId first for a push the mount must read.
    state.pushes += 1;
    const value = { message: { messageId: `push-${state.pushes}`, data: Buffer.from(JSON.stringify({ emailAddress: ADDRESS, historyId: String(state.historyId) })).toString("base64") } };
    const response = await fetch(`http://127.0.0.1:${front.port}/channels/gmail/greet`, { method: "POST",
      headers: { "content-type": "application/json", authorization: authorization() }, body: JSON.stringify(value) });
    expect(response.status).toBe(200); await settle();
  };
  /** Add one inbound mail (not yet notified). */
  const add = (id: string, from: string, text: string, threadId = THREAD, extra: readonly { name: string; value: string }[] = []) => {
    state.historyId += 1; records.push({ historyId: String(state.historyId), id });
    messages[id] = { id, threadId, labelIds: ["INBOX"], payload: { mimeType: "text/plain", body: { data: encode(text) }, headers: [
      { name: "From", value: from }, { name: "Subject", value: "Re: Approval required" }, { name: "Message-ID", value: `<${id}@example.test>` }, ...extra ] } };
  };
  const mail = async (id: string, from: string, text: string, threadId = THREAD, extra: readonly { name: string; value: string }[] = []) => {
    add(id, from, text, threadId, extra); await notify();
  };
  const mails = () => sent.map(mailOf);
  /** Approval mails, in send order; each went to one approver in a thread of its own. */
  const approvals = () => mails().filter(item => item.text.startsWith("Approval required"));
  const code = (index = 0) => { const found = codesIn(approvals()[index]?.text ?? ""); expect(found).toHaveLength(1); return found[0]!; };
  /** Reply in approval mail `index`'s thread, from its approver unless another From is given. */
  const answer = (id: string, index: number, text: string, from?: string, extra: readonly { name: string; value: string }[] = []) => {
    const target = approvals()[index]!; return mail(id, from ?? target.to, text, target.threadId, extra);
  };
  const resolves = () => seen.filter(call => call.path.endsWith("/resolve"));
  const texts = (text: string) => mails().filter(item => item.text === text);
  /** Seed the history cursor, then send the first question, which pauses at an approval. */
  const start = async () => { await notify(); await mail("m1", "Ada <ada@example.test>", "Please change it"); };
  const restart = async (next: ChannelInbox) => {
    await front.close(100); await mount.close(100);
    inbox = next; mount = createMount(); front = await openFront(); await settle();
  };
  return { token, upstreamToken, clientId, clientSecret, refreshToken, accessToken, runs, interrupts, seen, sent, state, mails, approvals, code,
    answer, resolves, texts, start, mail, add, notify, settle, restart, release, installation };
}
type Fixture = Awaited<ReturnType<typeof serve>>;
/**
 * No mail but an approval mail to its approver carries a code, and nothing to the requester or in the requester's
 * thread does. Each check looks for every code actually issued, in any case or separation, in the whole raw message
 * (headers included) and in its decoded text.
 */
const requesterNeverHoldsACode = (f: Pick<Fixture, "approvals" | "mails" | "installation">, issuedCount?: number) => {
  // Lens #5993 P2: every approval mail goes to exactly one configured approver, and the oracle cannot pass vacuously.
  const allowed = (f.installation.allowedApprovers ?? []).map(value => value.toLowerCase());
  const approvalMails = f.approvals();
  if (issuedCount === undefined) expect(approvalMails.length).toBeGreaterThan(0); else expect(approvalMails).toHaveLength(issuedCount);
  const issued = approvalMails.map(item => {
    expect(item.head.split("\r\n").filter(line => /^to:/i.test(line))).toHaveLength(1);
    expect(allowed).toContain(item.to.toLowerCase());
    expect(item.to).not.toBe("ada@example.test"); expect(item.threadId).not.toBe(THREAD);
    const found = codesIn(item.text); expect(found).toHaveLength(1); return normal(found[0]!);
  });
  expect(new Set(issued).size).toBe(issued.length);
  // Each approver's code is in its own approval mail only.
  for (const [index, code] of issued.entries()) {
    for (const [other, item] of approvalMails.entries()) if (other !== index) expect(normal(item.raw)).not.toContain(code);
  }
  // Sweep every mail sent, not only those that look like approval mails: a code-shaped string, in any case or
  // separation, may sit only in an approval mail to its own approver.
  const everyMail = f.mails(), requesterMails = everyMail.filter(value => !approvalMails.some(item => item.raw === value.raw));
  expect(requesterMails.length).toBeGreaterThan(0); // The requester always gets a code-free line (waiting, Studio-only or an outcome).
  for (const item of requesterMails) {
    expect(codesIn(item.raw)).toEqual([]); expect(codesIn(item.text)).toEqual([]);
    for (const code of issued) { expect(normal(item.raw)).not.toContain(code); expect(normal(item.text)).not.toContain(code); }
  }
};
const fakeClock = () => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("Gmail channel approvals: the code goes only to approvers", () => {
  it("each exact approver gets a new message in a thread of its own with its own code; the requester's thread gets a code-free line", async () => {
    const f = await serve({ approvers: [BOSS, LEAD] }); await f.start();
    const [first, second] = f.approvals();
    expect(f.approvals()).toHaveLength(2);
    expect(first).toMatchObject({ to: BOSS, inReplyTo: "" }); expect(second).toMatchObject({ to: LEAD, inReplyTo: "" });
    expect(new Set([first!.threadId, second!.threadId, THREAD]).size).toBe(3);
    expect(f.code(0)).not.toBe(f.code(1));
    for (const [index, item] of [first!, second!].entries()) {
      expect(item.text).toContain("Review change"); expect(item.text).toContain("Confirm the change");
      expect(item.text).toMatch(/APPROVE/); expect(item.text).toMatch(/REJECT/); expect(item.text).toMatch(/RESEND/);
      expect(item.text.split(f.code(index))).toHaveLength(2);
      expect(f.code(index).replace(/-/g, "")).toMatch(/^[A-Z2-7]{32}$/); // 160 random bits, RFC 4648 base32
      expect(item.head).not.toMatch(/^(?:Cc|Bcc):/im); expect(item.head).not.toMatch(CODE);
      for (const value of [f.token, f.upstreamToken, f.clientId, f.clientSecret, f.refreshToken, f.accessToken, "run-1", "interrupt-1", "thread-1",
        "approval-key", "checkpoint-1", "fixture-workflow"]) {
        expect(item.text).not.toContain(value); expect(item.head).not.toContain(value);
      }
    }
    expect(f.mails().filter(item => item.to === "ada@example.test")).toEqual([
      expect.objectContaining({ threadId: THREAD, inReplyTo: "<m1@example.test>", text: waitingFor(2) })]);
    requesterNeverHoldsACode(f);
    // A later notification with a newer, empty history neither re-sends the approval nor starts another run.
    f.state.historyId += 1; await f.notify(); expect(f.sent).toHaveLength(3); expect(f.runs).toHaveLength(1);
  });

  it("each pause gets a fresh code, bounded and with known credentials masked in the summary", async () => {
    const f = await serve({ reason: `Send ${"x".repeat(10_000)}` }); await f.start();
    expect(f.approvals()[0]!.text.length).toBeLessThan(4_000);
    const g = await serve({ reason: "plain" }); await g.start();
    expect(g.code()).not.toBe(f.code());
  });

  it("masks a held credential that appears in the approval reason", async () => {
    const clientSecret = secret();
    const f = await serve({ reason: `Use ${clientSecret}` });
    // The mount registered its own resolved values; register this one the same way through a second mailbox config.
    resolveGmailChannel({ ...base(), entryId: "other" }, { FIXTURE_GMAIL_CLIENT_ID: secret(), FIXTURE_GMAIL_CLIENT_SECRET: clientSecret, FIXTURE_GMAIL_REFRESH_TOKEN: secret() });
    await f.start();
    expect(f.approvals()[0]!.text).not.toContain(clientSecret);
  });

  it("the requester replying APPROVE <code> with a spoofed approver From in their own thread is refused", async () => {
    // lead@trusted.example is both an allowed sender and an approver, so the forged reply is admitted and reaches the approval check.
    const f = await serve({ approvers: [LEAD] }); await f.start(); f.state.pause = false;
    requesterNeverHoldsACode(f);
    // Even a leaked live code does not decide from the requester's thread, whatever the From says.
    await f.mail("m2", `Lead <${LEAD}>`, `APPROVE ${f.code()}`);
    await f.mail("m3", "ada@example.test", `APPROVE ${f.code()}`);
    expect(f.resolves()).toHaveLength(0);
    // The forged approver reply is dropped; the requester's own line is ordinary mail with the code removed.
    expect(f.runs).toHaveLength(2); expect(String(f.runs[1]!.input)).toBe("APPROVE [approval code removed]");
    expect(f.texts(REFUSED)).toHaveLength(0);
    // The code was not consumed: the approver can still decide in their own thread.
    await f.answer("m4", 0, `APPROVE ${f.code()}`);
    expect(f.resolves()).toHaveLength(1);
  });

  it("a requester who is also a listed approver is not asked; with no other approver the run waits for Studio", async () => {
    const f = await serve({ approvers: ["ada@example.test", BOSS] }); await f.start();
    expect(f.approvals().map(item => item.to)).toEqual([BOSS]);
    expect(f.texts(waitingFor(1))).toHaveLength(1);
    const g = await serve({ approvers: ["ada@example.test"] }); await g.start();
    expect(g.approvals()).toHaveLength(0); expect(g.texts(STUDIO_ONLY)).toHaveLength(1);
    requesterNeverHoldsACode(f); requesterNeverHoldsACode(g, 0);
  });

  it("an approver's code is refused from another approver's address or in another approver's thread, with the same fixed reply", async () => {
    const f = await serve({ approvers: [BOSS, LEAD] }); await f.start();
    await f.answer("m2", 0, `APPROVE ${f.code(0)}`, LEAD); // boss's code and thread, lead's From
    await f.answer("m3", 1, `APPROVE ${f.code(0)}`); // boss's code in lead's thread, from lead
    await f.answer("m4", 1, `APPROVE ${f.code(0)}`, BOSS); // boss's code from boss, but in lead's thread
    expect(f.resolves()).toHaveLength(0);
    const refusals = f.texts(REFUSED);
    expect(refusals.map(item => [item.to, item.threadId])).toEqual([[BOSS, f.approvals()[0]!.threadId], [LEAD, f.approvals()[1]!.threadId],
      [LEAD, f.approvals()[1]!.threadId]]);
    await f.answer("m5", 0, `APPROVE ${f.code(0)}`);
    expect(f.resolves()).toHaveLength(1);
  });

  it("APPROVE from the approver in their own thread resumes the same run and replies to the requester with its answer", async () => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ approvers: ["Boss@Example.test"], auth: { "*": request => { asked.push(request); return { allow: true }; } } }); await f.start();
    asked.length = 0;
    await f.answer("m2", 0, `APPROVE ${f.code()}\n\nOn Monday the agent wrote:\n> Approval required`, "BOSS <BOSS@example.test>");
    expect(f.runs).toHaveLength(1);
    expect(f.resolves()).toEqual([expect.objectContaining({ path: "/studio/v1/interrupts/interrupt-1/resolve",
      body: { decision: "approve", reason: `Approved in Gmail by ${BOSS}` }, prefer: "respond-async", key: expect.any(String) })]);
    expect(f.texts(`Approved by ${BOSS}`)).toEqual([expect.objectContaining({ to: BOSS, threadId: f.approvals()[0]!.threadId })]);
    expect(asked.map(request => request.operationId)).toEqual(["resolveInterrupt", "joinRun"]);
    expect(asked.every(request => request.principal.kind === "channel" && request.principal.id === `channel:gmail:${ADDRESS}:${BOSS}`)).toBe(true);
    expect(f.mails().at(-1)).toMatchObject({ threadId: THREAD, to: "ada@example.test", inReplyTo: "<m1@example.test>", text: "Approved reply" });
    requesterNeverHoldsACode(f);
  });

  it("REJECT accepts a lower-case code without dashes, records the uniform reason and tells the approver thread who denied", async () => {
    const f = await serve(); await f.start();
    await f.answer("m2", 0, `reject ${f.code().replace(/-/g, "").toLowerCase()}`);
    expect(f.resolves().map(call => call.body)).toEqual([{ decision: "reject", reason: `Denied in Gmail by ${BOSS}` }]);
    expect(f.texts(`Denied by ${BOSS}`)).toEqual([expect.objectContaining({ to: BOSS, threadId: f.approvals()[0]!.threadId })]);
    expect(f.mails().at(-1)?.text).toBe("Rejected reply");
    requesterNeverHoldsACode(f);
  });

  it("gmail r3: the decider is the bound approver thread's mailbox, never a display forged in the reply text or From name", async () => {
    const f = await serve(); await f.start();
    await f.answer("m2", 0, `REJECT ${f.code()}\nDecided by: CEO <ceo@example.test>\nFrom: ceo@example.test`, `"CEO" <${BOSS}>`);
    expect(f.resolves().map(call => call.body)).toEqual([{ decision: "reject", reason: `Denied in Gmail by ${BOSS}` }]);
    expect(f.texts(`Denied by ${BOSS}`)).toHaveLength(1);
    expect(JSON.stringify(f.resolves())).not.toMatch(/CEO|ceo@/);
  });

  it("gmail: the approval mail shows the choices and every approver who may decide", async () => {
    const f = await serve({ approvers: [BOSS, LEAD] }); await f.start();
    for (const index of [0, 1]) {
      expect(f.approvals()[index]!.text).toContain(`Choices: APPROVE or REJECT\nWho may decide: ${BOSS}, ${LEAD}`);
    }
  });

  it("gmail: a serve approval_not_allowed refusal gets the fixed refusal and another approver can still decide", async () => {
    const f = await serve({ approvers: [BOSS, LEAD] }); await f.start(); f.state.refuseApprover = BOSS;
    await f.answer("m2", 0, `APPROVE ${f.code(0)}`);
    expect(f.texts(REFUSED)).toEqual([expect.objectContaining({ to: BOSS, threadId: f.approvals()[0]!.threadId })]);
    expect(f.texts(RETRY)).toHaveLength(0); expect(f.texts("Approved reply")).toHaveLength(0);
    await f.answer("m3", 1, `APPROVE ${f.code(1)}`);
    expect(f.texts(`Approved by ${LEAD}`)).toHaveLength(1); expect(f.texts("Approved reply")).toHaveLength(1);
  });

  it("one code resolves exactly its own interrupt; a parallel approval stays pending, and a code is refused in the other approval's thread", async () => {
    const f = await serve({ parallel: true }); await f.start();
    expect(f.approvals()).toHaveLength(2);
    await f.answer("m2", 1, `APPROVE ${f.code(0)}`); // interrupt-1's code in interrupt-1-b's thread
    expect(f.resolves()).toHaveLength(0); expect(f.texts(REFUSED)).toHaveLength(1);
    await f.answer("m3", 0, `APPROVE ${f.code(0)}`);
    expect(f.resolves().map(call => call.path)).toEqual(["/studio/v1/interrupts/interrupt-1/resolve"]);
    expect(f.interrupts.find(item => item.id === "interrupt-1-b")?.status).toBe("pending");
    expect(f.texts("Approved reply")).toHaveLength(0);
    await f.answer("m4", 1, `APPROVE ${f.code(1)}`);
    expect(f.resolves().map(call => call.path)).toEqual(["/studio/v1/interrupts/interrupt-1/resolve", "/studio/v1/interrupts/interrupt-1-b/resolve"]);
    expect(f.texts("Approved reply")).toHaveLength(1); expect(f.approvals()).toHaveLength(2);
  });
});

describe("Gmail channel approvals: opt-in", () => {
  it.each([["absent", null], ["empty", []]] as const)("%s allowedApprovers mails no code and leaves the run waiting for Studio", async (_name, approvers) => {
    const f = await serve({ approvers }); await f.start(); f.state.pause = false;
    expect(f.approvals()).toHaveLength(0);
    expect(f.mails()).toEqual([expect.objectContaining({ threadId: THREAD, to: "ada@example.test", text: STUDIO_ONLY })]);
    await f.mail("m2", "ada@example.test", "APPROVE ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567");
    expect(f.resolves()).toHaveLength(0); expect(f.runs).toHaveLength(2);
    requesterNeverHoldsACode(f, 0);
  });

  it("refuses a domain-only or otherwise invalid allowedApprovers entry at startup, before any mail", async () => {
    const env = { FIXTURE_GMAIL_CLIENT_ID: secret(), FIXTURE_GMAIL_CLIENT_SECRET: secret(), FIXTURE_GMAIL_REFRESH_TOKEN: secret() };
    for (const entry of ["@trusted.example", "not-an-address", "@", "boss@example.test\n"]) {
      expect(() => resolveGmailChannel({ ...base(), allowedApprovers: [BOSS, entry] }, env)).toThrow("Gmail channel operation failed");
    }
    for (const ttl of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, "900000"]) {
      expect(() => resolveGmailChannel({ ...base(), allowedApprovers: [BOSS], approvalCodeTtlMs: ttl as number }, env)).toThrow("Gmail channel operation failed");
    }
    expect(() => resolveGmailChannel({ ...base(), allowedApprovers: ["Boss@Example.test"], approvalCodeTtlMs: 60_000 }, env)).not.toThrow();
    await expect(serve({ approvers: ["@trusted.example"] })).rejects.toThrow("Gmail channel operation failed");
  });

  it("an approver who is not an allowed sender cannot start runs, and their mail outside an approval thread is not admitted", async () => {
    const f = await serve(); await f.start();
    await f.mail("m2", BOSS, "Start something new", "boss-thread");
    await f.mail("m3", BOSS, `APPROVE ${f.code()}`, "boss-thread");
    expect(f.runs).toHaveLength(1); expect(f.resolves()).toHaveLength(0); expect(f.sent).toHaveLength(2);
    await f.answer("m4", 0, `APPROVE ${f.code()}`);
    expect(f.resolves()).toHaveLength(1);
  });
});

describe("Gmail channel approvals: refusals, expiry and lockout", () => {
  it("a quoted code is not a decision, and a forward from a non-approver or a sender in the approval thread decides nothing", async () => {
    const f = await serve(); await f.start(); f.state.pause = false; const code = f.code();
    await f.answer("m2", 0, `Looks fine to me\n\n> APPROVE ${code}`);
    await f.answer("m3", 0, `APPROVE ${code}`, "mallory@elsewhere.test");
    await f.answer("m4", 0, `APPROVE ${code}`, "ada@example.test");
    expect(f.resolves()).toHaveLength(0); expect(f.runs).toHaveLength(1);
    // Only the allowed sender's attempt was admitted; it is refused into the approver's thread, addressed to the approver.
    expect(f.texts(REFUSED)).toEqual([expect.objectContaining({ to: BOSS, threadId: f.approvals()[0]!.threadId })]);
    await f.answer("m5", 0, `APPROVE ${code}`);
    expect(f.resolves()).toHaveLength(1);
  });

  it("a reused code and a second decision get the same fixed refusal and resume once", async () => {
    const f = await serve({ approvers: [BOSS, LEAD] }); await f.start(); const code = f.code(0);
    f.add("m2", BOSS, `APPROVE ${code}`, f.approvals()[0]!.threadId); f.add("m3", LEAD, `REJECT ${f.code(1)}`, f.approvals()[1]!.threadId); await f.notify();
    expect(f.resolves()).toHaveLength(1); expect(f.resolves()[0]!.body).toMatchObject({ decision: "approve" });
    await f.answer("m4", 0, `APPROVE ${code}`);
    expect(f.resolves()).toHaveLength(1); expect(f.runs).toHaveLength(1);
    expect(f.texts(REFUSED).map(item => item.to)).toEqual([LEAD, BOSS]);
    expect(f.texts("Approved reply")).toHaveLength(1);
    requesterNeverHoldsACode(f);
  });

  it("a near-miss code is refused and the real code still works", async () => {
    const f = await serve(); await f.start(); const code = f.code();
    const changed = `${code.slice(0, -1)}${code.endsWith("A") ? "B" : "A"}`;
    await f.answer("m2", 0, `APPROVE ${changed}`); await f.answer("m3", 0, `APPROVE ${code.slice(0, -1)}`);
    expect(f.resolves()).toHaveLength(0);
    await f.answer("m4", 0, `APPROVE ${code}`); expect(f.resolves()).toHaveLength(1);
  });

  it("a code expires after approvalCodeTtlMs; RESEND from the approver mails a fresh code into the same thread and the old one stays dead", async () => {
    fakeClock();
    const f = await serve({ overrides: { approvalCodeTtlMs: 60_000 } }); await f.start(); const old = f.code(), thread = f.approvals()[0]!.threadId;
    advance(60_001);
    await f.answer("m2", 0, `APPROVE ${old}`);
    expect(f.resolves()).toHaveLength(0); expect(f.texts(REFUSED)).toHaveLength(1);
    await f.answer("m3", 0, "RESEND", "mallory@elsewhere.test"); // not admitted: no code to anyone else
    await f.answer("m4", 0, "resend\n\n> quoted approval mail");
    expect(f.approvals()).toHaveLength(2);
    expect(f.approvals()[1]).toMatchObject({ to: BOSS, threadId: thread });
    const fresh = f.code(1); expect(fresh).not.toBe(old);
    await f.answer("m5", 0, `APPROVE ${old}`);
    expect(f.resolves()).toHaveLength(0); expect(f.texts(REFUSED)).toHaveLength(2);
    await f.answer("m6", 0, `APPROVE ${fresh}`);
    expect(f.resolves()).toHaveLength(1);
    requesterNeverHoldsACode(f);
  });

  it("the default code lifetime is 15 minutes and never outlives the approval", async () => {
    fakeClock();
    const f = await serve(); await f.start();
    advance(15 * 60_000 + 1);
    await f.answer("m2", 0, `APPROVE ${f.code()}`); expect(f.resolves()).toHaveLength(0);
    const g = await serve({ expiresInMs: 60_000 }); await g.start();
    advance(60_001);
    await g.answer("m2", 0, `APPROVE ${g.code()}`); expect(g.resolves()).toHaveLength(0); expect(g.texts(REFUSED)).toHaveLength(1);
    // An expired approval cannot be renewed by RESEND.
    await g.answer("m3", 0, "RESEND"); expect(g.approvals()).toHaveLength(1); expect(g.texts(REFUSED)).toHaveLength(2);
  });

  it("five wrong codes across an approval's threads lock its email path; Studio still decides", async () => {
    const f = await serve({ approvers: [BOSS, LEAD] }); await f.start();
    const wrong = (index: number) => `APPROVE ${"ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-"}${["2222", "3333", "4444", "5555", "6666"][index]}`;
    for (let index = 0; index < 5; index += 1) await f.answer(`w${index}`, index % 2, wrong(index));
    expect(f.texts(REFUSED)).toHaveLength(4);
    expect(f.texts(LOCKED).map(item => [item.to, item.threadId]).sort()).toEqual([[BOSS, f.approvals()[0]!.threadId], [LEAD, f.approvals()[1]!.threadId]].sort());
    await f.answer("m2", 0, `APPROVE ${f.code(0)}`); await f.answer("m3", 1, "RESEND");
    expect(f.resolves()).toHaveLength(0); expect(f.texts(LOCKED)).toHaveLength(4); expect(f.approvals()).toHaveLength(2);
  });

  it("expired, already decided, wrong-code and wrong-approver refusals are one identical text that never echoes the reply", async () => {
    fakeClock();
    const f = await serve({ approvers: [BOSS, LEAD], overrides: { approvalCodeTtlMs: 60_000 } }); await f.start();
    const echo = "UNIQUE-ECHO-MARKER";
    await f.answer("m2", 0, `APPROVE ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567 ${echo}`); // not a decision line: ignored
    await f.answer("m3", 0, "APPROVE ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567"); // wrong code
    await f.answer("m4", 1, `APPROVE ${f.code(1)}`, BOSS); // wrong approver
    advance(60_001);
    await f.answer("m5", 0, `APPROVE ${f.code(0)}`); // expired
    await f.answer("m6", 1, "RESEND"); const fresh = f.code(2);
    await f.answer("m7", 1, `APPROVE ${fresh}`); // accepted
    await f.answer("m8", 1, `REJECT ${fresh}`); // already decided
    expect(f.resolves()).toHaveLength(1);
    expect(f.texts(REFUSED)).toHaveLength(4);
    // The accepted decision is told to its own approver thread; every refusal is the one fixed text.
    expect(f.texts(`Approved by ${LEAD}`)).toEqual([expect.objectContaining({ to: LEAD, threadId: f.approvals()[1]!.threadId })]);
    const fixed = f.mails().filter(item => !item.text.startsWith("Approval required") && item.to !== "ada@example.test" && item.text !== `Approved by ${LEAD}`);
    expect(new Set(fixed.map(item => item.text))).toEqual(new Set([REFUSED]));
    expect(JSON.stringify(f.mails())).not.toContain(echo);
  });
});

describe("Gmail channel approvals: decision failures and concurrency", () => {
  it("a Studio failure before the interrupt is resolved restores the approval, tells the approver to reply again, and a retry succeeds", async () => {
    const f = await serve(); await f.start(); const code = f.code(); f.state.failResolve = 1;
    await f.answer("m2", 0, `APPROVE ${code}`);
    expect(f.resolves()).toHaveLength(1); expect(f.texts("Approved reply")).toHaveLength(0);
    expect(f.texts(RETRY)).toEqual([expect.objectContaining({ to: BOSS, threadId: f.approvals()[0]!.threadId })]);
    await f.answer("m3", 0, `APPROVE ${code}`);
    expect(f.resolves()).toHaveLength(2); expect(f.texts("Approved reply")).toHaveLength(1);
    expect(f.resolves()[0]!.key).toBe(f.resolves()[1]!.key);
    expect(f.texts(REFUSED)).toHaveLength(0); expect(f.approvals()).toHaveLength(1);
  });

  it("a bound authorization denial before Studio is reached restores the approval and tells the approver to reply again", async () => {
    let deny = true;
    const f = await serve({ auth: { "runs:update": () => deny ? { allow: false, status: 403, reason: "Fixture denial" } : { allow: true } } }); await f.start();
    await f.answer("m2", 0, `APPROVE ${f.code()}`);
    expect(f.resolves()).toHaveLength(0); expect(f.texts(RETRY)).toHaveLength(1);
    expect(f.mails().filter(item => item.to === "ada@example.test")).toHaveLength(1);
    deny = false;
    await f.answer("m3", 0, `APPROVE ${f.code()}`);
    expect(f.resolves()).toHaveLength(1); expect(f.texts("Approved reply")).toHaveLength(1);
  });

  it("an approval decided in Studio meanwhile is closed by the next email decision, which is refused, and the requester still gets the outcome", async () => {
    const f = await serve(); await f.start();
    const index = f.interrupts.findIndex(item => item.id === "interrupt-1");
    f.interrupts[index] = { ...f.interrupts[index]!, status: "resolved", resolution: { decision: "approve", reason: null, answer: null, actor: "studio",
      resolvedAt: "2026-01-01T00:00:01Z", receiptId: "receipt-0" } };
    f.runs[0]!.status = "succeeded"; f.runs[0]!.output = "Approved in Studio";
    await f.answer("m2", 0, `APPROVE ${f.code()}`);
    expect(f.texts(REFUSED)).toHaveLength(1); expect(f.texts(RETRY)).toHaveLength(0);
    expect(f.mails().at(-1)).toMatchObject({ to: "ada@example.test", threadId: THREAD, text: "Approved in Studio" });
    await f.answer("m3", 0, `APPROVE ${f.code()}`);
    expect(f.texts(REFUSED)).toHaveLength(2); expect(f.texts("Approved in Studio")).toHaveLength(1);
  });

  it("a wrong reply read again after its refusal failed to send counts once toward the lock", async () => {
    const f = await serve(); await f.start(); const thread = f.approvals()[0]!.threadId;
    f.state.failSend = 4;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (attempt === 0) f.add("w0", BOSS, "APPROVE ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567", thread); else f.state.historyId += 1;
      await f.notify();
    }
    expect(f.texts(LOCKED)).toHaveLength(0); expect(f.texts(REFUSED)).toHaveLength(1);
    await f.answer("m2", 0, `APPROVE ${f.code()}`); expect(f.resolves()).toHaveLength(1);
  });

  it("a second decision that overlaps a held resolve is refused and the run resumes once", async () => {
    const f = await serve({ approvers: [BOSS, LEAD] }); await f.start(); f.state.holdResolve = true;
    f.add("m2", BOSS, `APPROVE ${f.code(0)}`, f.approvals()[0]!.threadId); const first = f.notify();
    await vi.waitFor(() => expect(f.resolves()).toHaveLength(1));
    // The second push arrives while the first decision is still unresolved at Studio.
    f.add("m3", LEAD, `REJECT ${f.code(1)}`, f.approvals()[1]!.threadId); const second = f.notify();
    // The mailbox queue is serial: while the resolve is held, the second reply is not read, refused or resolved.
    const count = f.sent.length; await new Promise(resolve => setTimeout(resolve, 200));
    expect(f.sent).toHaveLength(count); expect(f.resolves()).toHaveLength(1);
    f.release(); await Promise.all([first, second]);
    expect(f.resolves()).toHaveLength(1); expect(f.resolves()[0]!.body).toMatchObject({ decision: "approve" });
    expect(f.texts("Approved reply")).toHaveLength(1); expect(f.texts(REFUSED).map(item => item.to)).toEqual([LEAD]);
  });

  it("an approval reply whose push was admitted before a deployment stop decides nothing while stopped and decides once after resume", async () => {
    const f = await serve({ parallel: true }); await f.start(); f.state.holdResolve = true;
    f.add("m2", BOSS, `APPROVE ${f.code(0)}`, f.approvals()[0]!.threadId); const first = f.notify();
    await vi.waitFor(() => expect(f.resolves()).toHaveLength(1));
    // The second push is admitted before the stop and waits in the mailbox queue behind the held resolve.
    const admit = vi.spyOn(ChannelInbox.prototype, "admit");
    f.add("m3", BOSS, `APPROVE ${f.code(1)}`, f.approvals()[1]!.threadId); const second = f.notify();
    await vi.waitFor(() => expect(admit).toHaveBeenCalled());
    f.state.stopped = true;
    f.release(); await Promise.all([first, second]);
    expect(f.resolves().map(call => call.path)).toEqual(["/studio/v1/interrupts/interrupt-1/resolve"]);
    expect(f.interrupts.find(item => item.id === "interrupt-1-b")?.status).toBe("pending");
    expect(f.texts("Approved reply")).toHaveLength(0); expect(f.texts(REFUSED)).toHaveLength(0); expect(f.texts(RETRY)).toHaveLength(0);
    // After the resume the push is read again with the reply as received, so its code still decides.
    f.state.stopped = false;
    await vi.waitFor(() => expect(f.texts("Approved reply")).toHaveLength(1), { timeout: 15_000, interval: 100 });
    await f.settle();
    expect(f.resolves().map(call => call.path)).toEqual(["/studio/v1/interrupts/interrupt-1/resolve", "/studio/v1/interrupts/interrupt-1-b/resolve"]);
    expect(f.texts(REFUSED)).toHaveLength(0); expect(f.texts(RETRY)).toHaveLength(0); expect(f.runs).toHaveLength(1);
  }, 40_000);

  it.each(["failed", "cancelled"] as const)("a rejection that ends the run %s replies with the fixed outcome, not Studio's details", async status => {
    const f = await serve(); await f.start(); f.state.after = status;
    await f.answer("m2", 0, `REJECT ${f.code()}`);
    expect(f.mails().at(-1)).toMatchObject({ to: "ada@example.test", text: "Denied; the run did not continue." });
    expect(JSON.stringify(f.mails())).not.toContain("private Studio error");
  });
});

describe("Gmail rejection of a run core ends refused", () => {
  // Core ends a run whose required approval was rejected before any step succeeded as refused (WORKFLOW_APPROVAL_REJECTED).
  it("a reject ending refused delivers the Denied reply once", async () => {
    const f = await serve(); await f.start(); f.state.after = "refused";
    await f.answer("m2", 0, `REJECT ${f.code()}`);
    expect(f.mails().filter(mail => mail.to === "ada@example.test" && mail.text === "Denied; the run did not continue.")).toHaveLength(1);
    const replies = f.mails().filter(mail => mail.to === "ada@example.test" && !mail.text.startsWith("This run is waiting for approval"));
    expect(replies).toHaveLength(1); expect(replies[0]).toMatchObject({ threadId: THREAD, text: "Denied; the run did not continue." });
    expect(f.texts(RETRY)).toHaveLength(0);
    expect(JSON.stringify(f.mails())).not.toContain("private Studio error");
  });
});

describe("Gmail channel approvals: Studio decisions, RESEND limits, locks and expiry", () => {
  it("an email APPROVE after a Studio reject is refused, and the requester gets the rejected outcome Studio recorded", async () => {
    const f = await serve(); await f.start();
    const index = f.interrupts.findIndex(item => item.id === "interrupt-1");
    f.interrupts[index] = { ...f.interrupts[index]!, status: "resolved", resolution: { decision: "reject", reason: null, answer: null, actor: "studio",
      resolvedAt: "2026-01-01T00:00:01Z", receiptId: "receipt-0" } };
    f.runs[0]!.status = "cancelled"; f.runs[0]!.output = "private Studio error";
    await f.answer("m2", 0, `APPROVE ${f.code()}`);
    expect(f.texts(REFUSED)).toEqual([expect.objectContaining({ to: BOSS, threadId: f.approvals()[0]!.threadId })]);
    expect(f.mails().at(-1)).toMatchObject({ to: "ada@example.test", threadId: THREAD, text: "Denied; the run did not continue." });
    expect(f.texts("Approved, but I could not finish this request. Send your message again to retry.")).toHaveLength(0);
    requesterNeverHoldsACode(f);
  });

  it("a resolve that Studio records with another decision is not this reply's success: it is refused and the requester gets Studio's outcome", async () => {
    const f = await serve(); await f.start(); f.state.resolveAs = "reject";
    await f.answer("m2", 0, `APPROVE ${f.code()}`);
    expect(f.resolves()).toHaveLength(1);
    expect(f.texts(REFUSED)).toEqual([expect.objectContaining({ to: BOSS })]);
    expect(f.mails().at(-1)).toMatchObject({ to: "ada@example.test", threadId: THREAD, text: "Rejected reply" });
  });

  it("a resolve recorded as a reject for an email APPROVE of a run that then ends cancelled gives the requester the rejected outcome", async () => {
    const f = await serve(); await f.start(); f.state.resolveAs = "reject"; f.state.after = "cancelled";
    await f.answer("m2", 0, `APPROVE ${f.code()}`);
    expect(f.texts(REFUSED)).toEqual([expect.objectContaining({ to: BOSS })]);
    expect(f.mails().at(-1)).toMatchObject({ to: "ada@example.test", threadId: THREAD, text: "Denied; the run did not continue." });
    expect(f.texts("Approved, but I could not finish this request. Send your message again to retry.")).toHaveLength(0);
  });

  it("the resolve idempotency key binds the decision: a REJECT after a failed APPROVE is not a replay of it", async () => {
    const f = await serve(); await f.start(); const code = f.code(); f.state.failResolve = 1;
    await f.answer("m2", 0, `APPROVE ${code}`); expect(f.texts(RETRY)).toHaveLength(1);
    await f.answer("m3", 0, `REJECT ${code}`);
    expect(f.resolves().map(call => call.body.decision)).toEqual(["approve", "reject"]);
    expect(f.resolves()[0]!.key).not.toBe(f.resolves()[1]!.key);
    expect(f.mails().at(-1)).toMatchObject({ to: "ada@example.test", text: "Rejected reply" });
  });

  it("RESEND works once a minute per approver thread: a second one is refused and not counted, and the mailed code decides", async () => {
    fakeClock();
    const f = await serve(); await f.start(); const old = f.code();
    await f.answer("m2", 0, "RESEND"); expect(f.approvals()).toHaveLength(2); const fresh = f.code(1); expect(fresh).not.toBe(old);
    advance(59_000);
    await f.answer("m3", 0, "RESEND");
    expect(f.approvals()).toHaveLength(2); expect(f.texts(REFUSED)).toEqual([expect.objectContaining({ to: BOSS })]);
    // Not a wrong attempt: four wrong codes after it still do not lock the approval.
    for (let index = 0; index < 4; index += 1) await f.answer(`w${index}`, 0, `APPROVE ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-${["2222", "3333", "4444", "5555"][index]}`);
    expect(f.texts(LOCKED)).toHaveLength(0); expect(f.texts(REFUSED)).toHaveLength(5);
    await f.answer("m4", 0, `APPROVE ${fresh}`);
    expect(f.resolves()).toHaveLength(1); expect(f.texts("Approved reply")).toHaveLength(1);
    requesterNeverHoldsACode(f);
  });

  it("after the minute a RESEND mails a fresh code again, and a RESEND whose mail failed is answered when it is read again", async () => {
    fakeClock();
    const f = await serve(); await f.start();
    await f.answer("m2", 0, "RESEND"); advance(60_001);
    await f.answer("m3", 0, "RESEND"); expect(f.approvals()).toHaveLength(3);
    const g = await serve(); await g.start(); g.state.failSend = 1;
    await g.answer("m2", 0, "RESEND"); expect(g.approvals()).toHaveLength(1);
    // The failed push leaves the cursor; the next push reads the same RESEND again and mails the code this time.
    g.state.historyId += 1; await g.notify();
    expect(g.approvals()).toHaveLength(2); expect(g.texts(REFUSED)).toHaveLength(0);
    await g.answer("m3", 0, `APPROVE ${g.code(1)}`); expect(g.resolves()).toHaveLength(1);
  });

  it("a locked approval stays locked while its interrupt is pending: a later post for the same run mails it no new code", async () => {
    fakeClock();
    const f = await serve({ parallel: true }); await f.start(); expect(f.approvals()).toHaveLength(2);
    for (let index = 0; index < 5; index += 1) await f.answer(`w${index}`, 1, `APPROVE ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-${["2222", "3333", "4444", "5555", "6666"][index]}`);
    expect(f.texts(LOCKED)).toHaveLength(1);
    // Past the 24 hours a closed approval is remembered; interrupt-1-b is still pending in Studio.
    advance(24 * 60 * 60_000 + 60_000);
    await f.answer("m2", 0, "RESEND"); expect(f.approvals()).toHaveLength(3);
    // Deciding interrupt-1 joins the run again, which still waits at interrupt-1-b.
    await f.answer("m3", 0, `APPROVE ${f.code(2)}`);
    expect(f.resolves().map(call => call.path)).toEqual(["/studio/v1/interrupts/interrupt-1/resolve"]);
    expect(f.approvals()).toHaveLength(3);
    await f.answer("m4", 1, "RESEND"); expect(f.approvals()).toHaveLength(3); expect(f.texts(LOCKED)).toHaveLength(2);
  });

  it("a locked approval decided in Studio is forgotten 24 hours after the next reply finds it resolved", async () => {
    fakeClock();
    const f = await serve(); await f.start();
    for (let index = 0; index < 5; index += 1) await f.answer(`w${index}`, 0, `APPROVE ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-${["2222", "3333", "4444", "5555", "6666"][index]}`);
    expect(f.texts(LOCKED)).toHaveLength(1);
    const index = f.interrupts.findIndex(item => item.id === "interrupt-1");
    f.interrupts[index] = { ...f.interrupts[index]!, status: "resolved", resolution: { decision: "approve", reason: null, answer: null, actor: "studio",
      resolvedAt: "2026-01-01T00:00:01Z", receiptId: "receipt-0" } };
    await f.answer("m2", 0, "RESEND"); expect(f.texts(LOCKED)).toHaveLength(2);
    advance(24 * 60 * 60_000 + 60_000);
    // boss@example.test is not an allowed sender: once the approval is forgotten, its thread no longer admits that mail.
    await f.answer("m3", 0, "RESEND"); expect(f.texts(LOCKED)).toHaveLength(2); expect(f.approvals()).toHaveLength(1);
  });

  it.each([["in the past", { expiresInMs: -60_000 }], ["not a date", { expiresAt: "not-a-date" }]] as const)(
    "an approval whose expiresAt is %s gets the Studio-only line and no approver mail", async (_name, options) => {
      const f = await serve(options); await f.start();
      expect(f.approvals()).toHaveLength(0);
      expect(f.mails()).toEqual([expect.objectContaining({ threadId: THREAD, to: "ada@example.test", text: STUDIO_ONLY })]);
      requesterNeverHoldsACode(f, 0);
    });
});

describe("Gmail channel approvals: redaction", () => {
  it.each([["partly dashed", (code: string) => code.replace(/-/g, "").replace(/^(.{8})/, "$1-")],
    ["space separated", (code: string) => code.replace(/-/g, " ")], ["line broken", (code: string) => code.replace(/-/g, "\n")],
    ["quote wrapped", (code: string) => code.replace(/-/g, "\n> ")], ["bare", (code: string) => code.replace(/-/g, "")],
    ["lower case", (code: string) => code.toLowerCase()]] as const)("a live %s code pasted into ordinary mail never reaches run input", async (_name, form) => {
    const f = await serve(); await f.start(); f.state.pause = false;
    await f.mail("m2", "ada@example.test", `Should I send APPROVE ${form(f.code())} ?`);
    expect(f.resolves()).toHaveLength(0); expect(f.runs).toHaveLength(2);
    expect(String(f.runs[1]!.input)).toBe("Should I send APPROVE [approval code removed] ?");
  });

  it("only the shown dashed form is removed unconditionally; ordinary prose of short words is kept", async () => {
    const f = await serve(); await f.start(); f.state.pause = false;
    const prose = "THIS WILL MAKE SURE THAT YOUR TEAM GETS IT", spaced = "ABCD EFGH IJKL MNOP QRST UVWX YZ23 4567";
    await f.mail("m2", "ada@example.test", `${prose}; ${spaced}; ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567`);
    expect(String(f.runs[1]!.input)).toBe(`${prose}; ${spaced}; [approval code removed]`);
  });
});

describe("Gmail channel approvals: restart and docs", () => {
  it("restart: old codes stop working, the recorded run gets fresh approval mail and no new run, and the new code resumes it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-gmail-approval-restart-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    cleanups.push(async () => { store.close(); });
    const inbox = new ChannelInbox({ store });
    const f = await serve({ inbox, approvers: [LEAD] }); await f.start();
    const old = f.code(), installation = createHash("sha256").update(JSON.stringify(["fixture-deployment", ADDRESS, "greet"])).digest("hex");
    const [item] = inbox.pending("gmail", installation);
    expect(item).toMatchObject({ eventId: "message:m1", runId: "run-1", state: "admitted" });
    const next = new ChannelInbox({ store }); await f.restart(next);
    expect(f.approvals()).toHaveLength(2); expect(f.runs).toHaveLength(1);
    const fresh = f.code(1); expect(fresh).not.toBe(old); expect(f.approvals()[1]!.threadId).not.toBe(f.approvals()[0]!.threadId);
    // lead@trusted.example is also an allowed sender: its reply in the forgotten thread decides nothing and starts no run.
    await f.answer("m2", 0, `approve ${old.replace(/-/g, "").toLowerCase()}`);
    expect(f.resolves()).toHaveLength(0); expect(f.runs).toHaveLength(1); expect(f.sent).toHaveLength(4);
    await f.answer("m3", 1, `APPROVE ${fresh}`);
    expect(f.resolves()).toHaveLength(1); expect(f.mails().at(-1)).toMatchObject({ to: "ada@example.test", text: "Approved reply" });
    expect(next.get(item!)).toMatchObject({ state: "delivered", output: "Approved reply" });
    expect(next.pending("gmail", installation)).toEqual([]);
    const bytes = readdirSync(dir).map(name => readFileSync(path.join(dir, name)).toString("latin1")).join("\n");
    for (const value of [old, fresh, old.replace(/-/g, ""), fresh.replace(/-/g, "")]) expect(bytes).not.toContain(value);
    // A restart after delivery neither re-sends nor re-runs.
    const count = f.sent.length; await f.restart(new ChannelInbox({ store }));
    expect(f.sent).toHaveLength(count); expect(f.runs).toHaveLength(1);
  });

  it("the README's approval mail example is the mail an approver receives", async () => {
    const readme = readFileSync(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8");
    const block = /<!-- gmail-approval-mail -->\n```text\n([\s\S]*?)\n```/.exec(readme)?.[1];
    expect(block).toBeDefined();
    fakeClock(); vi.setSystemTime(new Date("2026-01-01T09:00:00Z"));
    const f = await serve(); await f.start();
    expect(f.approvals()[0]!.text.replace(CODE, "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567")).toBe(block);
  });
});

describe("the leak oracle itself (lens #5993 P2)", () => {
  const code = "ABCD-EFGH-2345-67AB-CDEF-GHIJ-KLMN-OPQR";
  const mail = (to: string, threadId: string, text: string): Mail =>
    ({ threadId, to, subject: "s", inReplyTo: "", head: `To: ${to}`, text, raw: `To: ${to}\r\n\r\n${text}` });
  const fake = (approvalMails: Mail[], others: Mail[]) => ({ approvals: () => approvalMails, mails: () => [...approvalMails, ...others],
    installation: { ...base(), allowedApprovers: [BOSS] } }) as unknown as Fixture;
  const approval = mail(BOSS, "approver-thread", `Approval required\n${code}`);
  const line = mail("ada@example.test", THREAD, "This run is waiting for approval by 1 approver(s).");

  it("passes a clean approval and a code-free requester line", () => {
    expect(() => requesterNeverHoldsACode(fake([approval], [line]))).not.toThrow();
  });
  it("fails an approval-looking mail with a code sent to the requester or into the requester's thread (lens #6345 P2-4)", () => {
    // The issued code itself, so only the recipient or thread rule can fail (lens #6398 P2-1); altered codes as a second check.
    // Each failure is pinned to its rule's message (lens #6428 P3-1): the allowed-list check names the address, the thread check the thread.
    expect(() => requesterNeverHoldsACode(fake([approval, mail("ada@example.test", "other-thread", `Approval required\n${code}`)], [line]))).toThrow(/to include .*ada@example\.test/);
    expect(() => requesterNeverHoldsACode(fake([approval, mail(BOSS, THREAD, `Approval required\n${code}`)], [line]))).toThrow(new RegExp(`not to be .*${THREAD}`));
    expect(() => requesterNeverHoldsACode(fake([approval, mail("ada@example.test", "other-thread", `Approval required\n${code.replace("A", "C")}`)], [line]))).toThrow(/to include .*ada@example\.test/);
  });
  it("fails a code mailed to an address off allowedApprovers, issued or altered (lens #6428 P3-2)", () => {
    // Control: the same issued code to BOSS in its own thread passes (the clean-approval test above), so only the address can fail here.
    expect(() => requesterNeverHoldsACode(fake([approval, mail("third@example.test", "other-thread", `Approval required\n${code}`)], [line]))).toThrow(/to include .*third@example\.test/);
    expect(() => requesterNeverHoldsACode(fake([approval, mail("third@example.test", "other-thread", `Approval required\n${code.replace("A", "B")}`)], [line]))).toThrow(/to include .*third@example\.test/);
  });
  it.each([["as shown", code], ["lower case", code.toLowerCase()], ["without dashes", code.replace(/-/g, "")], ["spaced", code.replace(/-/g, " ")]])(
    "fails the issued code reaching the requester %s", (_name, form) => {
      expect(() => requesterNeverHoldsACode(fake([approval], [mail("ada@example.test", THREAD, `waiting ${form}`)]))).toThrow();
    });
  it("fails when nothing was issued but codes were expected, or no code-free line exists", () => {
    expect(() => requesterNeverHoldsACode(fake([], [line]))).toThrow();
    expect(() => requesterNeverHoldsACode(fake([approval], []))).toThrow();
  });
  it("sweeps every sent mail: a code-bearing mail whose text does not start with \"Approval required\" fails, even to an approver", () => {
    for (const to of ["third@example.test", BOSS, "ada@example.test"]) {
      expect(() => requesterNeverHoldsACode(fake([approval], [line, mail(to, "other-thread", `Reminder\n${code}`)]))).toThrow();
      expect(() => requesterNeverHoldsACode(fake([approval], [line, mail(to, THREAD, `Reminder\n${code.toLowerCase().replace(/-/g, " ")}`)]))).toThrow();
    }
    // A code-shaped string that was never issued is a leak of the same kind.
    expect(() => requesterNeverHoldsACode(fake([approval], [line, mail("ada@example.test", THREAD, `Reminder\n${code.replace("ABCD", "WXYZ")}`)]))).toThrow();
  });
  it("fails an approval mail that carries another approver's code", () => {
    const other = "WXYZ-EFGH-2345-67AB-CDEF-GHIJ-KLMN-OPQR";
    const lead = mail(LEAD, "lead-thread", `Approval required\n${other}\n${code}`);
    expect(() => requesterNeverHoldsACode(fake([approval, lead], [line]))).toThrow();
  });
});

describe("the sent-mail reader itself (lens #5993 P2)", () => {
  const encoded = (head: string[], text = "hello") => ({ threadId: "t", raw: Buffer.from([...head, "", Buffer.from(text).toString("base64")].join("\r\n")).toString("base64url") });
  const lines = ["From: agent@example.test", "To: boss@example.test", "Subject: s", "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64"];
  it("reads a mail made only of allowed headers", () => {
    expect(mailOf(encoded([...lines, "Message-ID: <a@example.test>", "In-Reply-To: <b@example.test>", "References: <b@example.test>", "Date: Wed, 18 Nov 2026 00:00:00 +0000"]))).toMatchObject({ to: "boss@example.test", text: "hello" });
  });
  it.each([
    ["a folded To that hides a second recipient", [...lines.slice(0, 2), " , third@example.test", ...lines.slice(2)]],
    ["a tab-folded Subject", [...lines.slice(0, 3), "\tmore", ...lines.slice(3)]],
    ["a header name off the allowlist", [...lines, "X-Extra: 1"]],
    ["a Delivered-To header", [...lines, "Delivered-To: third@example.test"]],
    ["a line that is not a header", [...lines, "third@example.test"]],
    ["a second To", [...lines, "To: third@example.test"]],
    ["a bare LF inside a header line", [...lines.slice(0, 2), "Subject: s\nDelivered-To: third@example.test", ...lines.slice(3)]]
  ])("rejects %s", (_name, head) => {
    expect(() => mailOf(encoded(head))).toThrow();
  });
});

const AR = (value: string) => ({ name: "Authentication-Results", value });
const GOOGLE = (...results: string[]) => AR(["mx.google.com", ...results].join("; "));
const PASS_ALIGNED = GOOGLE("dkim=pass header.i=@example.test header.s=s1 header.b=abc", "spf=pass (google.com: domain of boss@example.test designates 203.0.113.9 as permitted sender) smtp.mailfrom=boss@example.test", "dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=example.test");
const STRICT = { overrides: { requireAuthenticatedSender: true } } as const;

describe("Gmail channel approvals: requireAuthenticatedSender", () => {
  const decides = async (f: Fixture, id: string, headers: Array<{ name: string; value: string }>, from?: string) => {
    await f.answer(id, 0, `APPROVE ${f.code()}`, from, headers);
  };
  const refusedAndOpen = (f: Fixture, refused = 1) => {
    expect(f.resolves()).toHaveLength(0); expect(f.texts(REFUSED)).toHaveLength(refused); expect(f.texts(LOCKED)).toHaveLength(0);
  };

  it("an aligned dmarc=pass decides", async () => {
    const f = await serve(STRICT); await f.start();
    await decides(f, "m2", [GOOGLE("dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=example.test")]);
    expect(f.resolves()).toHaveLength(1); expect(f.texts("Approved reply")).toHaveLength(1);
    requesterNeverHoldsACode(f);
  });
  it("REJECT and RESEND need the same proof", async () => {
    const f = await serve(STRICT); await f.start();
    await f.answer("m2", 0, "RESEND"); await f.answer("m3", 0, `REJECT ${f.code()}`);
    expect(f.approvals()).toHaveLength(1); expect(f.resolves()).toHaveLength(0); expect(f.texts(REFUSED)).toHaveLength(2);
    await f.answer("m4", 0, "RESEND", undefined, [PASS_ALIGNED]);
    expect(f.approvals()).toHaveLength(2);
    await f.answer("m5", 0, `REJECT ${f.code(1)}`, undefined, [PASS_ALIGNED]);
    expect(f.resolves()).toHaveLength(1); expect(f.texts("Rejected reply")).toHaveLength(1);
  });
  it("an aligned dkim=pass or spf=pass decides, and a parent domain of From counts as aligned", async () => {
    for (const [index, result] of ["dkim=pass header.i=@example.test header.d=example.test", "spf=pass smtp.mailfrom=boss@example.test",
      "spf=pass smtp.mailfrom=example.test", "dkim=pass header.d=example.test"].entries()) {
      const f = await serve({ ...STRICT, approvers: ["boss@mail.example.test"] }); await f.start();
      await decides(f, `r${index}`, [GOOGLE(result)]);
      expect(f.resolves()).toHaveLength(1);
    }
    const g = await serve(STRICT); await g.start();
    await decides(g, "m9", [GOOGLE("dkim=pass header.d=example.test")]);
    expect(g.resolves()).toHaveLength(1);
  });
  it("dmarc never accepts a parent: header.from must equal a sub-domain From exactly (lens #6398 P2-2)", async () => {
    const parent = await serve({ ...STRICT, approvers: ["boss@mail.example.test"] }); await parent.start();
    await decides(parent, "p1", [GOOGLE("dmarc=pass header.from=example.test")]);
    refusedAndOpen(parent);
    const equal = await serve({ ...STRICT, approvers: ["boss@mail.example.test"] }); await equal.start();
    await decides(equal, "p2", [GOOGLE("dmarc=pass header.from=mail.example.test")]);
    expect(equal.resolves()).toHaveLength(1);
  });
  it("spf or dkim passing for another domain is refused, and so is a pass for a sibling or child domain of From", async () => {
    for (const [index, result] of ["spf=pass smtp.mailfrom=boss@evil.test", "dkim=pass header.d=evil.test", "dkim=pass header.d=notexample.test",
      "dkim=pass header.d=sub.example.test", "spf=pass smtp.mailfrom=sub.example.test", "dkim=pass header.d=test", "dkim=fail header.d=example.test",
      "dkim=passed header.d=example.test", "spf=neutral smtp.mailfrom=boss@example.test", "dmarc=fail header.from=example.test",
      "dmarc=none header.from=example.test", "dmarc=passed header.from=example.test", "dmarc=pass header.from=evil.test"].entries()) {
      const f = await serve(STRICT); await f.start();
      await decides(f, `r${index}`, [GOOGLE(result)]);
      refusedAndOpen(f);
    }
  });
  it("dkim/spf align only on the organizational domain: a public-suffix parent is refused (RFC 7489 3.2)", async () => {
    const uk = "boss@mail.example.co.uk";
    for (const [index, [from, result]] of ([
      [uk, "dkim=pass header.d=co.uk"], [uk, "spf=pass smtp.mailfrom=co.uk"], [uk, "spf=pass smtp.mailfrom=boss@co.uk"], [uk, "dkim=pass header.d=uk"],
      ["boss@example.com", "dkim=pass header.d=com"], ["boss@example.com", "spf=pass smtp.mailfrom=com"],
      ["boss@example.com", "dkim=pass header.d=com."]] as const).entries()) {
      const f = await serve({ ...STRICT, approvers: [from] }); await f.start();
      await decides(f, `s${index}`, [GOOGLE(result)]);
      refusedAndOpen(f);
    }
    for (const [index, [from, result]] of ([
      [uk, "dkim=pass header.d=example.co.uk"], [uk, "spf=pass smtp.mailfrom=boss@example.co.uk"], [uk, "dkim=pass header.d=mail.example.co.uk"],
      ["boss@example.com", "dkim=pass header.d=example.com"],
      // Private-registry suffixes are not public suffixes under the ICANN-only rule: github.io is the organizational domain of x.github.io.
      ["boss@x.github.io", "dkim=pass header.d=github.io"]] as const).entries()) {
      const f = await serve({ ...STRICT, approvers: [from] }); await f.start();
      await decides(f, `y${index}`, [GOOGLE(result)]);
      expect(f.resolves()).toHaveLength(1);
    }
  });
  it("an IP-literal From domain never aligns by parent", async () => {
    for (const result of ["dkim=pass header.d=2.0.1", "dkim=pass header.d=0.1", "spf=pass smtp.mailfrom=boss@0.1"]) {
      const f = await serve({ ...STRICT, approvers: ["boss@10.2.0.1"] }); await f.start();
      await decides(f, "ip", [GOOGLE(result)]);
      refusedAndOpen(f);
    }
  });
  it("a comment or quoted value that tries to end a comment early and add a fake result is refused (fail closed)", async () => {
    // Each smuggled result is fully aligned, so only the parser (not alignment) can refuse it (lens #6345 P2-1).
    const tricks = ['spf=fail (google.com: domain of "x\\) ; dmarc=pass header.from=example.test ; (y"@evil.test does not designate 203.0.113.9 as permitted sender) smtp.mailfrom=evil.test',
      "dkim=fail (unbalanced ( comment) ; dmarc=pass header.from=example.test ; (still open header.d=evil.test",
      'dkim=fail (bad "quote) ; dkim=pass header.d=example.test ; (" header.d=evil.test',
      "dkim=fail (dkim=pass header.d=example.test) header.d=example.test", "dmarc=fail header.from=example.test (dmarc=pass)"];
    for (const [index, result] of tricks.entries()) {
      const f = await serve(STRICT); await f.start();
      await decides(f, `t${index}`, [GOOGLE(result)]);
      refusedAndOpen(f);
    }
  });
  it("dmarc needs exactly one header.from equal to the From domain; a repeated property makes a result unreadable (lens #6344 P2, #6345 P2-2)", async () => {
    const refused = [["dmarc=pass"], ["dmarc=pass header.from=evil.test"], ["dmarc=pass header.from=example.test.evil.test"],
      ["dmarc=pass header.from=sub.example.test"], ["dmarc=pass header.from=test"], ["dmarc=pass header.from=example.test header.from=evil.test"],
      ["dkim=pass header.d=example.test header.d=evil.test"], ["spf=pass smtp.mailfrom=example.test smtp.mailfrom=evil.test"],
      ["spf=pass smtp.helo=example.test"], ["dkim=fail header.d=example.test", "dkim=pass header.d=evil.test"]];
    for (const [index, results] of refused.entries()) {
      const f = await serve(STRICT); await f.start();
      await decides(f, `q${index}`, [GOOGLE(...results)]);
      refusedAndOpen(f);
    }
    for (const [index, result] of ["dmarc=pass header.from=EXAMPLE.TEST", "dmarc=pass header.from=example.test."].entries()) {
      const f = await serve(STRICT); await f.start();
      await decides(f, `a${index}`, [GOOGLE(result)]);
      expect(f.resolves()).toHaveLength(1);
    }
  });
  it("no Authentication-Results header is refused with the fixed text", async () => {
    const f = await serve(STRICT); await f.start();
    await decides(f, "m2", []);
    refusedAndOpen(f);
    expect(f.texts(REFUSED)).toEqual([expect.objectContaining({ to: BOSS, threadId: f.approvals()[0]!.threadId })]);
    requesterNeverHoldsACode(f);
  });
  it("a proof from an Authentication-Results line that is not Google's, or not the topmost one, is ignored", async () => {
    const forged = AR("attacker.example; dmarc=pass header.from=example.test");
    const f = await serve(STRICT); await f.start();
    await decides(f, "m2", [forged]);
    await decides(f, "m3", [forged, GOOGLE("dmarc=fail header.from=example.test")]);
    await decides(f, "m4", [GOOGLE("dmarc=fail header.from=example.test"), GOOGLE("dmarc=pass header.from=example.test")]);
    await decides(f, "m5", [AR("mx.google.com.evil.test; dmarc=pass header.from=example.test")]);
    refusedAndOpen(f, 4);
    // Only the topmost header counts: Google's lower stamp is never searched for when another server's is on top.
    await decides(f, "m6", [forged, GOOGLE("dmarc=pass header.from=example.test")]);
    refusedAndOpen(f, 5);
    // Google's stamp on top decides; a header below it from another server is ignored.
    await decides(f, "m7", [GOOGLE("dmarc=pass header.from=example.test"), forged]);
    expect(f.resolves()).toHaveLength(1);
  });
  it("refused decisions are not wrong attempts: any number of them never lock, and the real reply still decides", async () => {
    const f = await serve(STRICT); await f.start();
    for (let index = 0; index < 8; index += 1) await decides(f, `u${index}`, []);
    for (let index = 0; index < 8; index += 1) await f.answer(`x${index}`, 0, `APPROVE ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-${["2222", "3333", "4444", "5555", "6666", "7777", "2233", "3344"][index]}`);
    refusedAndOpen(f, 16);
    await decides(f, "m2", [PASS_ALIGNED]);
    expect(f.resolves()).toHaveLength(1); expect(f.texts("Approved reply")).toHaveLength(1);
  });
  it("a wrong code with proof still counts toward the five-attempt lock", async () => {
    const f = await serve(STRICT); await f.start();
    for (let index = 0; index < 5; index += 1) await f.answer(`w${index}`, 0, `APPROVE ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-${["2222", "3333", "4444", "5555", "6666"][index]}`, undefined, [PASS_ALIGNED]);
    expect(f.texts(LOCKED)).toHaveLength(1);
  });
  it("(control) off by default: a reply with no header decides exactly as before, and a false value is the same", async () => {
    for (const overrides of [undefined, { requireAuthenticatedSender: false }]) {
      const f = await serve(overrides === undefined ? {} : { overrides }); await f.start();
      await decides(f, "m2", []);
      expect(f.resolves()).toHaveLength(1); expect(f.texts(REFUSED)).toHaveLength(0);
    }
  });
  it("refuses a non-boolean requireAuthenticatedSender at startup", () => {
    const env = { FIXTURE_GMAIL_CLIENT_ID: "a", FIXTURE_GMAIL_CLIENT_SECRET: "b", FIXTURE_GMAIL_REFRESH_TOKEN: "c" };
    for (const value of ["true", 1, null, {}, []]) {
      expect(() => resolveGmailChannel({ ...base(), allowedApprovers: [BOSS], requireAuthenticatedSender: value as boolean }, env)).toThrow("Gmail channel operation failed");
    }
    expect(() => resolveGmailChannel({ ...base(), allowedApprovers: [BOSS], requireAuthenticatedSender: true }, env)).not.toThrow();
  });
});
