import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CHANNEL_APPROVED_FAILED, CHANNEL_DENIED, runReply } from "./channel-send.js";
import { channelApprovalDecidedText, channelApprovalNotAllowed, channelApprovalPrompt, channelApprovalRecord, channelDecisionReason } from "./channel-approval-text.js";
import { getDomain } from "tldts";
import { maskKnownCredentialValues } from "@omega/core";
import type { GmailInboundMessage, GmailOutboundMessage, GmailSentMessage } from "@omega/gateway";
import { listInterrupts, resolveInterrupt, type StudioClient, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import type { ChannelInboxItem } from "./channel-inbox.js";
import type { GmailChannelConfig } from "./channels-gmail.js";

// Deliberately process-local: neither the key nor pending codes survive a serve restart.
const approvalKey = randomBytes(32);
const fault = () => new Error("Gmail channel operation failed");
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
// 20 random bytes: 160 bits, exactly 32 RFC 4648 base32 characters, sent as eight dash-separated groups of four.
const CODE_BYTES = 20;
const DECISION = /^(approve|reject)[ \t]+([a-z2-7]{4}(?:-?[a-z2-7]{4}){7})[ \t]*$/i;
const RESEND = /^resend$/i;
const REDACTED = "[approval code removed]";
/** Fixed replies. None carries a code, and none repeats any part of the message that caused it. */
const REFUSED = "This approval code was not accepted.";
const LOCKED = "Too many wrong approval codes: email approval for this action is locked. Decide it in Studio.";
const RETRY = "The decision could not be applied. Reply again with the same first line.";
const STUDIO_ONLY = "This run is waiting for approval in Studio.";
const waitingFor = (count: number) => `This run is waiting for approval by ${count} approver(s).`;
/** Default lifetime of one emailed code; a code never outlives its approval. */
export const GMAIL_APPROVAL_CODE_TTL_MS = 15 * 60_000;
/** Wrong codes (or right codes from the wrong address) accepted per approval, across its approver threads, before its email path locks. */
const MAX_WRONG = 5;
/** One RESEND per approver thread per minute; another inside the window is refused and not counted as a wrong attempt. */
const RESEND_INTERVAL_MS = 60_000;
// Closed approvals and issued code keys are remembered for refusals and redaction, bounded in time and number.
const CLOSED_TTL_MS = 24 * 60 * 60 * 1000, REMEMBERED_MAX = 10_000;

interface ApprovalOptions {
  readonly clientFor: (from: string) => StudioClient;
  /** Commit the final text on the original admission, reply in its Gmail thread, then mark it delivered. */
  readonly deliver: (item: ChannelInboxItem, message: GmailInboundMessage, output: unknown) => Promise<void>;
  /** The run once it has ended or waits at an approval, or undefined when it waits for a decision on a tool call: the mount carries it on. */
  readonly join: (client: StudioClient, runId: string, message: GmailInboundMessage, item: ChannelInboxItem) => Promise<StudioRunView | undefined>;
  /** Send text into a message's Gmail thread, addressed to that message's sender. */
  readonly reply: (message: GmailInboundMessage, text: string) => Promise<void>;
  /** Send a new message that starts a Gmail thread of its own. */
  readonly send: (message: GmailOutboundMessage) => Promise<GmailSentMessage>;
  readonly enqueue: (work: () => Promise<void>) => void;
  readonly unavailable: () => boolean;
  readonly draining: () => boolean;
  /** The deployment's stop: while it answers true, a valid reply decides nothing and its code stays usable. */
  readonly stopped?: () => boolean;
}
/** One pending approval of one run: decided by email only through its approver threads. */
interface Approval {
  readonly run: StudioRunView; readonly interrupt: StudioInterrupt;
  /** The requester's original message and admission; the final answer goes there, never a code. */
  readonly message: GmailInboundMessage; readonly item: ChannelInboxItem;
  /**
   * studio: email approvals are off for it; deciding: a decision is in flight; closed states are kept until `until`. A
   * locked approval is kept while its interrupt is pending, so it is never mailed again with a fresh attempt count.
   */
  state: "studio" | "open" | "deciding" | "decided" | "locked";
  /**
   * The approvers asked: `allowedApprovers` without the address in the request's From. That From is not verified, so
   * leaving out a listed approver who is the requester is best effort only.
   */
  readonly approvers: readonly string[];
  /** Wrong attempts, counted once per Gmail message id even if the message is read again after a failed reply. */
  readonly counted: Set<string>; until: number; readonly threads: ApproverThread[];
}
/** The Gmail thread this mount started with one approver. Its code is the only one that decides in it. */
interface ApproverThread {
  readonly approval: Approval; readonly approver: string;
  /** Our own sent message, so replies go into this thread and only to this approver. */
  readonly target: GmailInboundMessage;
  code?: ApproverCode;
  /** When RESEND last minted a code here. */
  resentAt?: number;
}
interface ApproverCode { readonly binding: string; readonly seal: Buffer; readonly expiresAt: number }
const base32 = (bytes: Buffer) => {
  let bits = "", out = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  for (let index = 0; index + 5 <= bits.length; index += 5) out += BASE32[Number.parseInt(bits.slice(index, index + 5), 2)];
  return out;
};
const isBase32 = (char: string) => /^[A-Za-z2-7]$/.test(char);
const isAlnum = (char: string) => /^[A-Za-z0-9]$/.test(char);
// Between code groups a client may put dashes (ASCII or Unicode), whitespace, line breaks and quote markers.
const isSeparator = (char: string) => /^[-\s>\u00AD\u200B-\u200D\u2010-\u2015\u2212\uFF0D]$/.test(char);
const normalize = (code: string) => [...code].filter(isBase32).join("").toUpperCase();
const codeKey = (code: string) => createHmac("sha256", approvalKey).update(`gmail-approval-code\0${normalize(code)}`).digest("hex");
const sealOf = (binding: string, code: string) => createHmac("sha256", approvalKey).update(JSON.stringify([binding, normalize(code)])).digest();
/** Exactly the form the mail shows: eight groups of four joined by single ASCII dashes (any letter case). */
const shownForm = (value: string) => value.length === 39 && [...value].every((char, index) => index % 5 === 4 ? char === "-" : isBase32(char));
const sameRun = (value: StudioRunView, run: StudioRunView) => value.id === run.id && value.entryId === run.entryId && value.threadId === run.threadId;
const expired = (item: StudioInterrupt) => item.expiresAt !== null && !(Date.parse(item.expiresAt) > Date.now());
const bounded = (text: string, max: number) => {
  const masked = maskKnownCredentialValues(text).replace(/\r\n?/g, "\n");
  return masked.length > max ? `${masked.slice(0, max - 1)}…` : masked;
};
const minute = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
/** Lower-cased mailbox, or undefined when it is not an address at all. */
const addressOf = (from: string) => from.includes("@") ? from.toLowerCase() : undefined;
/**
 * Whether Google's Authentication-Results for this message (the topmost header, read by the adapter only when it is
 * mx.google.com's) shows `dmarc=pass` with exactly one `header.from` equal to the From domain, or `dkim=pass` /
 * `spf=pass` with exactly one `header.d` / `smtp.mailfrom` equal to the From domain or a parent of it that is not a
 * public suffix and has the same organizational domain (relaxed DMARC alignment, RFC 7489 3.2; ICANN suffixes only). It proves the sender's domain, not the mailbox. Anything unreadable,
 * repeated, oversized, absent or other than "pass" is false.
 */
function authenticated(message: GmailInboundMessage): boolean {
  const value = message.authenticationResults, from = addressOf(message.from);
  if (value === undefined || from === undefined || value.length > 4_096 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) return false;
  const fromDomain = from.slice(from.lastIndexOf("@") + 1);
  if (!/^[a-z0-9.-]+$/.test(fromDomain) || !fromDomain.includes(".") || fromDomain.endsWith(".")) return false;
  const domainOf = (raw: string | undefined) => {
    const d = raw?.toLowerCase().replace(/^.*@/, "").replace(/\.$/, "");
    return d !== undefined && d.includes(".") && /^[a-z0-9.-]+$/.test(d) ? d : undefined;
  };
  const organizational = (domain: string) => getDomain(domain, { allowPrivateDomains: false }) ?? undefined;
  const fromOrganization = organizational(fromDomain);
  const aligned = (raw: string | undefined) => {
    const d = domainOf(raw);
    if (d === undefined) return false;
    if (fromDomain === d) return true;
    // A parent aligns only inside one organizational domain: never a public suffix, an IP, or another registrant's name.
    return fromOrganization !== undefined && fromDomain.endsWith(`.${d}`) && organizational(d) === fromOrganization;
  };
  const equal = (raw: string | undefined) => domainOf(raw) === fromDomain;
  let bare = value;
  for (let previous = ""; previous !== bare;) { previous = bare; bare = bare.replace(/\([^()]*\)/g, " "); }
  // Fail closed on anything this small reader cannot parse exactly: a quote or backslash (an escape or quoted string could
  // end a comment early and add a fake result) or a parenthesis left over after the comments are removed.
  if (/[\\"]/.test(value) || /[()]/.test(bare)) return false;
  for (const result of bare.split(";").slice(1)) {
    const [head, ...properties] = result.trim().split(/\s+/);
    const [method, outcome, ...extra] = (head ?? "").toLowerCase().split("=");
    if (outcome !== "pass" || extra.length > 0) continue;
    // A property given more than once makes its result unreadable (lens #6344 P3-3).
    const property = (name: string) => {
      const values = properties.filter(item => item.toLowerCase().startsWith(`${name}=`));
      return values.length === 1 ? values[0]!.slice(name.length + 1) : undefined;
    };
    if (method === "dmarc" && equal(property("header.from"))) return true;
    if (method === "dkim" && aligned(property("header.d"))) return true;
    if (method === "spf" && aligned(property("smtp.mailfrom"))) return true;
  }
  return false;
}
/** First line of a message, read as `APPROVE <code>`, `REJECT <code>` or `RESEND`; anything else is not an approval reply. */
function parseGmailApprovalLine(text: string): { readonly kind: "approve" | "reject"; readonly code: string } | { readonly kind: "resend" } | undefined {
  const first = text.replace(/^\uFEFF/, "").trimStart().split(/\r?\n/, 1)[0]!.trim();
  if (RESEND.test(first)) return { kind: "resend" };
  const match = DECISION.exec(first);
  return match ? { kind: match[1]!.toLowerCase() as "approve" | "reject", code: normalize(match[2]!) } : undefined;
}

/**
 * Gmail approvals: when a Gmail-started run waits at a human approval, each exact address on `allowedApprovers` other
 * than the address in the request's From gets a new message, in a Gmail thread of its own, with the pending action and
 * a fresh one-time code for that approver. The requester's thread gets only a code-free "waiting" line. A reply whose
 * first line is `APPROVE <code>` or `REJECT <code>` decides only when it arrives in that approver's own thread, from
 * that approver's address, with that approver's live code; `RESEND` there mails the approver a fresh code, at most once
 * a minute. Studio remains the authority for resolving the interrupt and resuming its run. Without exact
 * `allowedApprovers` (or when the request's From is the only one listed, or the approval's expiry is past or invalid),
 * nothing is mailed but the "waiting for approval in Studio" line: email approvals are off by default.
 *
 * Threat model: an email `From` header can be spoofed, and unless `requireAuthenticatedSender` is set this mount does not
 * read the Authentication-Results header, so SPF/DKIM/DMARC results are not checked. From only selects which approver a
 * reply claims to be. The authenticator is the code: 160 random bits, mailed only to one approver address, stored as a
 * keyed hash bound to the entry, run, approval, approver address and approver thread, expiring after
 * `approvalCodeTtlMs` (or with the approval, if sooner) and spent by the first decision. A requester who is not a
 * listed approver never receives a code. Excluding a listed approver's own address is best effort: it compares the
 * request's unverified From, so an approver who sends from another allowed address, or forges its From, is asked like
 * any other approver. Email approvals do not enforce separation of duties. Each `allowedApprovers` entry must be an
 * individual mailbox: a group or alias delivers the code to every member, the requester included. A forged approver
 * From, or anyone who can get a message into an approver thread, can spend wrong attempts and trigger the five-attempt
 * lock, which leaves the decision to Studio; a forged approver From can also RESEND at most once a minute and rotate
 * that approver's code (a nuisance: the code is still mailed only to the approver). Anyone who can read an approver's
 * thread (a delegate, a forward, a compromised mailbox) holds the code until it is spent or expires. Codes, attempt
 * counts and locks are process-local: a restart, or more than 10,000 remembered approvals, clears a lock and re-sends the
 * still-pending approval with new codes and a fresh count.
 */
export function createGmailApprovals(config: GmailChannelConfig, options: ApprovalOptions) {
  const approvals = new Map<string, Approval>(), threads = new Map<string, ApproverThread>(), issued = new Map<string, number>();
  const approvers = [...new Set((config.allowedApprovers ?? []).map(value => value.toLowerCase()))];
  const ttl = config.approvalCodeTtlMs ?? GMAIL_APPROVAL_CODE_TTL_MS;
  const subject = `Approval required (${config.entryId})`;
  const forget = (key: string, approval: Approval) => {
    for (const thread of approval.threads) if (threads.get(thread.target.threadId) === thread) threads.delete(thread.target.threadId);
    approvals.delete(key);
  };
  const close = (approval: Approval, state: "decided" | "locked") => {
    // A lock lasts while the interrupt is pending: sweep shortens it once the interrupt expires, and post or a reply to
    // the locked approval once Studio no longer lists it as pending.
    approval.state = state; approval.until = state === "locked" ? Number.POSITIVE_INFINITY : Date.now() + CLOSED_TTL_MS;
    for (const thread of approval.threads) delete thread.code;
  };
  const sweep = () => {
    const now = Date.now();
    for (const [key, approval] of approvals) {
      if ((approval.state === "open" || approval.state === "locked") && expired(approval.interrupt)) {
        approval.until = Math.min(approval.until, now + CLOSED_TTL_MS);
        for (const thread of approval.threads) delete thread.code;
      }
      if (approval.until <= now) forget(key, approval);
    }
    // Over the cap, closed approvals go first, oldest first; a lock still pending goes only after all of those.
    for (const lasting of [false, true]) {
      for (const [key, approval] of approvals) {
        if (approvals.size <= REMEMBERED_MAX) break;
        if (approval.state !== "open" && approval.state !== "deciding" && Number.isFinite(approval.until) !== lasting) forget(key, approval);
      }
    }
    for (const [key, until] of issued) if (until <= now) issued.delete(key);
    while (issued.size > REMEMBERED_MAX) issued.delete(issued.keys().next().value!);
  };
  /** A fresh code for one approver thread: the previous one stops working before the new one is usable. */
  const mint = (approval: Approval) => {
    const code = base32(randomBytes(CODE_BYTES));
    const expiresAt = approval.interrupt.expiresAt === null ? Date.now() + ttl : Math.min(Date.now() + ttl, Date.parse(approval.interrupt.expiresAt));
    return { code, expiresAt, shown: code.match(/.{4}/g)!.join("-") };
  };
  const arm = (thread: ApproverThread, code: string, expiresAt: number) => {
    const { approval } = thread, binding = JSON.stringify([config.deploymentId, config.address, config.entryId, approval.run.id,
      approval.interrupt.id, approval.run.threadId, thread.approver, thread.target.threadId]);
    const armed: ApproverCode = { binding, seal: sealOf(binding, code), expiresAt };
    thread.code = armed;
    issued.set(codeKey(code), Date.now() + CLOSED_TTL_MS);
    return armed;
  };
  const mailText = (approval: Approval, approver: string, shown: string, expiresAt: number) => {
    // The approval record's title, detail and choices (the reply words) and every approver asked, credentials masked.
    const record = channelApprovalRecord(approval.interrupt, approval.approvers, "gmail");
    const prompt = channelApprovalPrompt({ title: bounded(record.title, 200), detail: record.detail === undefined ? undefined : bounded(record.detail, 2_000),
      allowed: record.allowed }, approval.approvers, 4_000, { approve: "APPROVE", deny: "REJECT" });
    const lines = [`Approval required: ${prompt.text}`];
    if (approval.interrupt.tool?.toolName) lines.push(`Tool: ${bounded(approval.interrupt.tool.toolName, 200)}`);
    lines.push(`Requested by: ${bounded(approval.message.from, 254)} (From not verified)`, "",
      "To decide, reply to this message. The first line of your reply must be APPROVE or REJECT, a space, and this one-time code:", "",
      shown, "", `The code works once, only from ${approver} in this thread, and expires at ${minute(expiresAt)}.`,
      "If it has expired, reply RESEND for a new one.");
    return lines.join("\n");
  };

  async function complete(item: ChannelInboxItem, message: GmailInboundMessage, rejected: boolean) {
    // The mount commits this fixed text before sending; recovery never needs Studio error/output values.
    await options.deliver(item, message, rejected ? CHANNEL_DENIED : CHANNEL_APPROVED_FAILED);
    if (!rejected) throw fault(); // Preserve failure reporting, but only after completing the inbox item.
  }

  /** Mail one approval to every approver, then tell the requester's thread how many were asked. */
  async function ask(approval: Approval) {
    if (approval.state === "studio") { await options.reply(approval.message, STUDIO_ONLY); return; }
    // The requester's thread is told first: a failure here leaves no armed code behind.
    await options.reply(approval.message, waitingFor(approval.approvers.length));
    for (const approver of approval.approvers) {
      const { code, expiresAt, shown } = mint(approval);
      // The approval expired after the requester was told it is waiting: mail no code that could not be used.
      if (!(expiresAt > Date.now())) return;
      const sent = await options.send({ to: approver, subject, text: mailText(approval, approver, shown, expiresAt) });
      // Gmail files a message sent without a thread id in a new thread; anything else would mix approvers.
      if (threads.has(sent.threadId) || sent.threadId === approval.message.threadId) throw fault();
      const thread: ApproverThread = { approval, approver, target: { id: sent.id, threadId: sent.threadId, from: approver, subject,
        messageId: sent.messageId, references: "", text: "" } };
      // Sent before the code is usable: a failed send leaves nothing that could be spent.
      arm(thread, code, expiresAt);
      approval.threads.push(thread); threads.set(sent.threadId, thread);
    }
  }

  /** After a join: mail each new pending approval to its approvers. True when the run is waiting or its outcome was sent. */
  async function post(client: StudioClient, run: StudioRunView, message: GmailInboundMessage, item: ChannelInboxItem): Promise<boolean> {
    // Studio calls human-approval stops "waiting"; an interrupted attempt may also retain a pending interrupt.
    const terminal = run.status === "failed" || run.status === "refused" || run.status === "cancelled";
    if (!terminal && run.status !== "waiting" && run.status !== "interrupted") return false;
    if (options.unavailable() || run.entryId !== config.entryId || !run.threadId) throw fault();
    const status = terminal ? "resolved" : "pending";
    const list = await listInterrupts(client, { runId: run.id, status });
    const pending = list.interrupts.filter(value => value.status === status && value.kind === "approval" &&
      value.decisions.includes("approve") && value.decisions.includes("reject"));
    for (const interrupt of pending) {
      if (!interrupt.id || interrupt.runId !== run.id || interrupt.entryId !== config.entryId || interrupt.threadId !== run.threadId) throw fault();
    }
    if (terminal) {
      // Restart may have lost the decision after Studio resolved it but before any reply was committed.
      const latest = pending.filter(value => value.resolution?.decision === "approve" || value.resolution?.decision === "reject" || value.resolution?.decision === "respond")
        .sort((a, b) => Date.parse(b.resolution!.resolvedAt) - Date.parse(a.resolution!.resolvedAt))[0];
      if (!latest) return false;
      await complete(item, message, latest.resolution!.decision !== "approve");
      return true; // Handled here; the mount must not fall through to its success-only delivery path.
    }
    // A locked approval of this run that Studio no longer lists as pending was resolved there: forget it in time.
    for (const approval of approvals.values()) {
      if (approval.state === "locked" && approval.run.id === run.id && !pending.some(value => value.id === approval.interrupt.id)) {
        approval.until = Math.min(approval.until, Date.now() + CLOSED_TTL_MS);
      }
    }
    sweep();
    // Reserved synchronously, before any await: a concurrent join of the same run cannot mail the same approval twice.
    // An approval already known here (open, in flight or restored after a failed decision) keeps its threads and codes.
    const fresh: Array<[string, Approval]> = [];
    for (const interrupt of pending) {
      const key = JSON.stringify([run.id, interrupt.id]);
      if (approvals.has(key)) continue;
      // Best effort: the listed approver whose address equals the request's unverified From is not asked. An approver
      // writing from another allowed address, or forging its From, is asked like any other approver.
      const asked = approvers.filter(approver => approver !== addressOf(message.from));
      // An approval with a past or invalid expiry is left to Studio: no code is minted for it.
      const open = asked.length > 0 && !expired(interrupt);
      const approval: Approval = { run, interrupt, message, item, state: open ? "open" : "studio", approvers: open ? asked : [],
        counted: new Set(), until: open ? Number.POSITIVE_INFINITY : Date.now() + CLOSED_TTL_MS, threads: [] };
      approvals.set(key, approval); fresh.push([key, approval]);
    }
    for (const [index, [, approval]] of fresh.entries()) {
      try { await ask(approval); }
      catch {
        // Forget this approval and every one not yet mailed, so redelivery or a restart asks again with new codes.
        for (const [key, value] of fresh.slice(index)) forget(key, value);
        throw fault();
      }
    }
    return pending.length > 0;
  }

  /** True only when Studio lists the approval as no longer pending; any doubt counts as still pending. */
  async function resolvedElsewhere(client: StudioClient, approval: Approval): Promise<boolean> {
    try {
      if (options.unavailable() || options.draining()) return false;
      const list = await listInterrupts(client, { runId: approval.run.id, status: "pending" });
      return !list.interrupts.some(value => value.id === approval.interrupt.id);
    } catch { return false; }
  }

  /** Send the requester the outcome Studio recorded, without assuming which decision resolved the approval. */
  async function recorded(client: StudioClient, approval: Approval) {
    const joined = await options.join(client, approval.run.id, approval.message, approval.item);
    if (joined === undefined) return;
    if (!sameRun(joined, approval.run)) throw fault();
    // A failed or cancelled run takes post()'s terminal path, which reads the resolution Studio recorded.
    if (await post(client, joined, approval.message, approval.item)) return;
    if (joined.status !== "succeeded") throw fault();
    await options.deliver(approval.item, approval.message, runReply(joined));
  }

  async function decide(approval: Approval, thread: ApproverThread, key: string, decision: "approve" | "reject") {
    const from = thread.approver;
    let client: StudioClient | undefined;
    try {
      if (options.unavailable() || options.draining() || expired(approval.interrupt)) throw fault();
      client = options.clientFor(from);
      // The decision is part of the key: a retry of this reply replays it, a reply with the other decision never does.
      const idempotencyKey = `gmail:${createHash("sha256").update(JSON.stringify([approval.run.id, approval.interrupt.id, thread.approver, key, decision])).digest("hex")}`;
      const resolved = await resolveInterrupt(client, approval.interrupt.id, { decision,
        reason: channelDecisionReason("Gmail", decision, bounded(from, 254)) },
        { background: true, idempotencyKey });
      if (!sameRun(resolved.run, approval.run) || resolved.interrupt.id !== approval.interrupt.id || resolved.interrupt.runId !== approval.run.id ||
        resolved.interrupt.entryId !== config.entryId || resolved.interrupt.threadId !== approval.run.threadId || resolved.interrupt.status !== "resolved" ||
        resolved.interrupt.resolution?.decision !== decision) throw fault();
    } catch (error) {
      // Serve refused this approver (the step's approvers do not name them): nothing was decided. The reply gets the fixed
      // refusal and the approval stays open for an approver who may decide; it is not a wrong code.
      if (channelApprovalNotAllowed(error)) {
        if (approval.state === "deciding") approval.state = "open";
        await options.reply(thread.target, REFUSED).catch(() => undefined);
        return;
      }
      // Decided elsewhere meanwhile (in Studio, or recorded with another decision): close it here and refuse this reply.
      // The requester gets the outcome Studio recorded, never one derived from this reply's decision.
      if (client !== undefined && await resolvedElsewhere(client, approval)) {
        close(approval, "decided");
        await options.reply(thread.target, REFUSED).catch(() => undefined);
        await recorded(client, approval);
        return;
      }
      // Studio has not (verifiably) resolved it: undo the spend so the same reply can decide again.
      if (approval.state === "deciding") approval.state = "open";
      await options.reply(thread.target, RETRY).catch(() => undefined);
      throw fault();
    }
    close(approval, "decided");
    if (client === undefined) throw fault();
    // The approver's thread is told who decided; a failed send never holds back the requester's answer.
    await options.reply(thread.target, channelApprovalDecidedText(decision, thread.approver)).catch(() => undefined);
    const joined = await options.join(client, approval.run.id, approval.message, approval.item);
    if (joined === undefined) return;
    if (!sameRun(joined, approval.run)) throw fault();
    if (joined.status === "failed" || joined.status === "refused" || joined.status === "cancelled") { await complete(approval.item, approval.message, decision === "reject"); return; }
    if (await post(client, joined, approval.message, approval.item)) return;
    if (joined.status !== "succeeded") throw fault();
    await options.deliver(approval.item, approval.message, runReply(joined));
  }

  /**
   * Read one fresh inbound message that arrived in an approver thread this mount started. Undefined: not such a
   * thread, so the caller treats the message as ordinary mail. Otherwise every state change happens synchronously
   * here (so competing replies can never resume twice) and the returned work sends the fixed reply, if any.
   */
  function take(message: GmailInboundMessage): (() => Promise<void>) | undefined {
    if (!threads.has(message.threadId)) return undefined;
    sweep();
    const thread = threads.get(message.threadId);
    if (!thread) return async () => undefined;
    const parsed = parseGmailApprovalLine(message.text), approval = thread.approval, from = addressOf(message.from);
    // Anything else in an approver thread (a question, a quoted code) is neither a decision nor run input.
    if (!parsed) return async () => undefined;
    const tell = (text: string) => async () => { await options.reply(thread.target, text); };
    if (approval.state === "locked") {
      return async () => {
        await options.reply(thread.target, LOCKED);
        // Decided in Studio since the lock: stop holding it, so it is forgotten like any closed approval.
        if (await resolvedElsewhere(options.clientFor(thread.approver), approval)) approval.until = Math.min(approval.until, Date.now() + CLOSED_TTL_MS);
      };
    }
    if (approval.state !== "open" || expired(approval.interrupt)) return tell(REFUSED);
    // Optional sender proof: an unproven decision is refused with the fixed text and is not a wrong attempt.
    if (config.requireAuthenticatedSender === true && !authenticated(message)) return tell(REFUSED);
    if (parsed.kind === "resend") {
      if (from !== thread.approver) return tell(REFUSED);
      // Rate limited per approver thread; a refused RESEND is not a wrong attempt.
      const now = Date.now();
      if (thread.resentAt !== undefined && now - thread.resentAt < RESEND_INTERVAL_MS) return tell(REFUSED);
      const { code, expiresAt, shown } = mint(approval);
      // Armed now, so the previous code stops working at once; nobody knows the new one until it is mailed.
      const armed = arm(thread, code, expiresAt); thread.resentAt = now;
      return async () => {
        try { await options.reply(thread.target, mailText(approval, thread.approver, shown, expiresAt)); }
        catch (error) {
          // Never mailed: drop it (unless something replaced it) and let this RESEND, read again, mail a code.
          if (thread.code === armed) { delete thread.code; if (thread.resentAt === now) delete thread.resentAt; }
          throw error;
        }
      };
    }
    const code = thread.code;
    const right = code !== undefined && timingSafeEqual(code.seal, sealOf(code.binding, parsed.code));
    if (!right || from !== thread.approver) {
      approval.counted.add(message.id);
      if (approval.counted.size < MAX_WRONG) return tell(REFUSED);
      close(approval, "locked");
      return async () => {
        const sends = await Promise.allSettled(approval.threads.map(value => options.reply(value.target, LOCKED)));
        if (sends.some(result => result.status === "rejected")) throw fault();
      };
    }
    if (code.expiresAt <= Date.now()) return tell(REFUSED);
    // Refuse before consuming: the approval stays open for restart instead of spending the code.
    if (options.unavailable() || options.draining() || options.stopped?.() === true) throw fault();
    approval.state = "deciding";
    options.enqueue(() => decide(approval, thread, codeKey(parsed.code), parsed.kind));
    return async () => undefined;
  }

  /**
   * Remove approval codes from text that becomes run input or is stored: the shown dashed form of any code, in any
   * letter case, and any other eight-group form (spaces, line breaks, quote markers, Unicode dashes or no separators)
   * only when it normalizes to a code this process issued in the last 24 hours. Ordinary prose made of four-letter
   * words is left alone. Linear in the text length.
   */
  function redact(text: string): string {
    const chars = [...text], cuts: Array<[number, number]> = [];
    // Tokens are maximal ASCII alphanumeric runs; a usable token is base32 only, a whole number of groups of four.
    let run: Array<{ start: number; end: number; groups: number }> = [];
    const flush = () => {
      for (let first = 0; first < run.length; first += 1) {
        let groups = 0;
        for (let last = first; last < run.length && groups < 8; last += 1) {
          groups += run[last]!.groups;
          if (groups !== 8) continue;
          const start = run[first]!.start, end = run[last]!.end, value = chars.slice(start, end).join("");
          if (shownForm(value) || issued.has(codeKey(value))) cuts.push([start, end]);
        }
      }
      run = [];
    };
    for (let index = 0; index < chars.length;) {
      if (!isAlnum(chars[index]!)) {
        if (!isSeparator(chars[index]!)) flush();
        index += 1; continue;
      }
      let end = index;
      while (end < chars.length && isAlnum(chars[end]!)) end += 1;
      const length = end - index, usable = length % 4 === 0 && chars.slice(index, end).every(isBase32);
      if (usable) { run.push({ start: index, end, groups: length / 4 }); } else flush();
      index = end;
    }
    flush();
    if (cuts.length === 0) return text;
    let out = "", at = 0;
    for (const [start, end] of cuts.sort((a, b) => a[0] - b[0])) {
      if (end <= at) continue;
      if (start >= at) out += chars.slice(at, start).join("") + REDACTED;
      at = end;
    }
    return out + chars.slice(at).join("");
  }
  /**
   * Whether this message, in no approver thread this process knows, is an approval reply from an approver address (for
   * example in an old approver thread after a restart). The mount drops it: it is not run input.
   */
  const stale = (message: GmailInboundMessage) => !threads.has(message.threadId) && approvers.includes(addressOf(message.from) ?? "") &&
    parseGmailApprovalLine(message.text) !== undefined;
  /** Whether this message is in an approver thread this mount started, from an address on `allowedApprovers`. */
  const owns = (message: GmailInboundMessage) => threads.has(message.threadId) && approvers.includes(addressOf(message.from) ?? "");
  return { post, take, redact, owns, stale, clear: () => { approvals.clear(); threads.clear(); issued.clear(); } };
}
