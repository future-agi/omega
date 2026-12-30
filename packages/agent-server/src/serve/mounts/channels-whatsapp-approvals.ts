import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CHANNEL_APPROVED_FAILED, runReply } from "./channel-send.js";
import { channelApprovalDecidedText, channelApprovalNotAllowed, channelApprovalPrompt, channelApprovalRecord, channelDecisionReason, channelDisplayName } from "./channel-approval-text.js";
import type { WhatsAppAdapter } from "@omega/gateway";
import { listInterrupts, resolveInterrupt, type StudioClient, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import type { ChannelInboxItem } from "./channel-inbox.js";
import type { MessageEvent } from "@omega/gateway";

// WhatsApp reply-button approvals. Deliberately process-local: nonces do not survive a serve restart, so an old button
// answers "Expired" and Studio still decides. Studio owns the interrupt, the authorization and the run's resumption; this
// file is only the chat surface. Single replica: the nonce table is in memory.

/** The longest a button stays live: WhatsApp's 24-hour customer-service window. */
const WINDOW_MS = 24 * 3_600_000;
const SEEN_LIMIT = 4096;
const BODY_LIMIT = 1024;
const idPattern = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})$/;
const fault = () => new Error("WhatsApp channel operation failed");

/**
 * Fixed texts: nothing from a request, a button id or a Studio error is put in a reply. A decision is answered with
 * "Approved by <name>" or "Denied by <name>" (channel-approval-text.ts); `approved` and `rejected` stay exported.
 */
export const WHATSAPP_APPROVAL_TEXT = Object.freeze({
  approved: "Approved.", rejected: "Rejected.", notAllowed: "Not allowed", expired: "Expired", decided: "Already decided", retry: "Not decided; try again",
  rejectedRun: "The run did not continue.", failedRun: CHANNEL_APPROVED_FAILED
});

/**
 * One inbound `interactive.button_reply` from a verified webhook. `name` is the sender's WhatsApp profile name from the
 * webhook's `contacts`, when it carries one: shown as who decided, never used to authorize.
 */
export interface WhatsAppButtonReply { readonly messageId: string; readonly from: string; readonly buttonId: string; readonly name?: string }

interface Options {
  readonly deploymentId: string; readonly entryId: string; readonly phoneNumberId: string;
  readonly approvers: readonly string[]; readonly appSecret: string;
  readonly adapter: Pick<WhatsAppAdapter, "send" | "sendButtons">;
  readonly clientFor: (event: MessageEvent) => StudioClient;
  readonly deliver: (item: ChannelInboxItem<MessageEvent>, output: unknown) => Promise<void>;
  /** The run once it has ended or waits at an approval, or undefined when it waits for a decision on a tool call: the mount carries it on. */
  readonly join: (client: StudioClient, runId: string, item: ChannelInboxItem<MessageEvent>) => Promise<StudioRunView | undefined>;
  readonly enqueue: (key: string, work: () => Promise<void>) => void;
  readonly keyOf: (waId: string) => string;
  readonly unavailable: () => boolean;
  /** How often a conversation with no buttons checks Studio for its run (milliseconds); a trusted test seam. Default 10 s. */
  readonly pollMs?: number;
}
interface Pending {
  readonly interrupt: StudioInterrupt; readonly run: StudioRunView; readonly item: ChannelInboxItem<MessageEvent>; readonly waId: string;
  readonly expiresAtMs: number; inflight: boolean; decided: boolean; attempt?: "approve" | "reject";
}

const sameRun = (value: StudioRunView, run: StudioRunView) => value.id === run.id && value.entryId === run.entryId && value.threadId === run.threadId;
const log = (line: string) => { process.stderr.write(`omega serve: ${line}\n`); };

export function createWhatsAppApprovals(options: Options) {
  const pending = new Map<string, Pending>(), seen = new Set<string>();
  // Keyed per mount from its app-secret material; never sent.
  const key = createHmac("sha256", options.appSecret).update(`omega whatsapp approval button v1\0${options.deploymentId}\0${options.phoneNumberId}\0${options.entryId}`).digest();
  const mac = (entry: Pending, decision: "approve" | "reject") => createHmac("sha256", key)
    .update(JSON.stringify([entry.interrupt.id, decision, entry.run.id, entry.run.threadId, entry.waId, options.entryId])).digest().subarray(0, 16).toString("base64url");
  const sameText = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const say = async (waId: string, text: string) => { try { await options.adapter.send(waId, text); } catch { /* fixed line below */ } };
  const belongs = (interrupt: StudioInterrupt, run: StudioRunView) => interrupt.id !== "" && interrupt.runId === run.id &&
    interrupt.entryId === options.entryId && interrupt.threadId === run.threadId;
  const stale = (entry: Pending) => Date.now() >= entry.expiresAtMs;
  let stopped = false;
  const sleepers = new Set<() => void>();
  const sleep = (ms: number) => new Promise<void>(resolve => {
    const timer = setTimeout(() => { sleepers.delete(wake); resolve(); }, ms); timer.unref();
    const wake = () => { clearTimeout(timer); resolve(); };
    sleepers.add(wake);
  });

  const watchers = new Map<string, Promise<void>>(), deliveries = new Map<string, Promise<void>>(), delivered = new Set<string>();
  const liveButton = (runId: string) => [...pending.values()].some(entry => entry.run.id === runId && !entry.decided && !stale(entry));
  /** The run's reply is delivered once, whichever path (a tap, a watcher) reaches it first; a failed delivery may be tried again. */
  function deliverOnce(run: StudioRunView, item: ChannelInboxItem<MessageEvent>, output: unknown): Promise<void> {
    if (delivered.has(run.id)) return Promise.resolve();
    const held = deliveries.get(run.id);
    if (held !== undefined) return held;
    const job: Promise<void> = options.deliver(item, output).then(() => {
      delivered.add(run.id);
      if (delivered.size > SEEN_LIMIT) delivered.delete(delivered.values().next().value as string);
    }).finally(() => { if (deliveries.get(run.id) === job) deliveries.delete(run.id); });
    deliveries.set(run.id, job);
    return job;
  }

  /**
   * One step of continuing a run after its approvals: joins it and delivers its reply once. With a `decision` (one has landed in Studio) a
   * run that waits on a further approval is prompted for it; without one (a conversation with no buttons) a waiting run is left waiting.
   */
  async function proceed(client: StudioClient, run: StudioRunView, item: ChannelInboxItem<MessageEvent>, decision?: "approve" | "reject"): Promise<"delivered" | "waiting"> {
    const joined = await options.join(client, run.id, item);
    if (joined === undefined) return "delivered"; // The mount delivers it after the decision.
    if (!sameRun(joined, run)) throw fault();
    if (joined.status === "failed" || joined.status === "refused" || joined.status === "cancelled") {
      // After a reject the reply to "Rejected." is complete: record an empty output so the inbox item finishes without a second text.
      await deliverOnce(run, item, decision === undefined ? WHATSAPP_APPROVAL_TEXT.rejectedRun : decision === "reject" ? "" : WHATSAPP_APPROVAL_TEXT.failedRun);
      return "delivered";
    }
    if (decision !== undefined && await post(client, joined, item)) return "waiting";
    if (joined.status !== "succeeded") { if (decision === undefined) return "waiting"; throw fault(); }
    await deliverOnce(run, item, runReply(joined));
    return "delivered";
  }

  /**
   * One watcher per run (a redelivery or a second post() joins it): the run is joined every few seconds until its reply is delivered or
   * the 24-hour window passes. It serves a conversation that has no buttons (the prompt could not be sent, or its sender cannot approve)
   * and a decision that landed whose continuation failed, which would otherwise lose the reply. It ends early only when a live button
   * will carry the run on.
   */
  function watch(client: StudioClient, run: StudioRunView, item: ChannelInboxItem<MessageEvent>, decision?: "approve" | "reject"): Promise<void> {
    const held = watchers.get(run.id);
    if (held !== undefined) return held;
    const job: Promise<void> = (async () => {
      const until = Date.now() + WINDOW_MS;
      while (!stopped && !options.unavailable() && Date.now() < until) {
        await sleep(options.pollMs ?? 10_000);
        if (stopped || options.unavailable()) return;
        try {
          const step = await proceed(client, run, item, decision);
          if (step === "delivered" || (decision !== undefined && liveButton(run.id))) return;
        } catch { /* try again at the next poll; nothing from the error is kept */ }
      }
    })().finally(() => { if (watchers.get(run.id) === job) watchers.delete(run.id); });
    watchers.set(run.id, job);
    return job;
  }

  /** Posts one button message per pending approval of a waiting run; true when the run's reply now waits on a decision. */
  async function post(client: StudioClient, run: StudioRunView, item: ChannelInboxItem<MessageEvent>): Promise<boolean> {
    if (run.status !== "waiting" && run.status !== "interrupted") return false;
    if (options.unavailable() || run.entryId !== options.entryId || !run.threadId) throw fault();
    for (const [nonce, entry] of pending) if (stale(entry)) pending.delete(nonce);
    const list = await listInterrupts(client, { runId: run.id, status: "pending" });
    const approvals = list.interrupts.filter(value => value.status === "pending" && value.kind === "approval" &&
      value.decisions.includes("approve") && value.decisions.includes("reject"));
    for (const interrupt of approvals) if (!belongs(interrupt, run)) throw fault();
    const waId = item.payload.source.chatId;
    let prompted = 0;
    for (const interrupt of approvals) {
      // A conversation whose sender cannot approve is shown nothing: no label and no reason.
      if (!options.approvers.includes(waId)) continue;
      if ([...pending.values()].some(entry => entry.run.id === run.id && entry.interrupt.id === interrupt.id && !entry.decided && !stale(entry))) continue;
      const nonce = randomBytes(16).toString("base64url");
      const limit = interrupt.expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(interrupt.expiresAt);
      const entry: Pending = { interrupt, run, item, waId, expiresAtMs: Math.min(Date.now() + WINDOW_MS, Number.isNaN(limit) ? 0 : limit), inflight: false, decided: false };
      if (stale(entry)) continue;
      pending.set(nonce, entry);
      // Only this conversation's own number can decide its buttons, so it is who may decide.
      const body = channelApprovalPrompt(channelApprovalRecord(interrupt, [waId], "whatsapp"), [waId], BODY_LIMIT, { deny: "Reject" }).text;
      let sent = false;
      try {
        sent = (await options.adapter.sendButtons(waId, body, [
          { id: `${nonce}.${mac(entry, "approve")}`, title: "Approve" }, { id: `${nonce}.${mac(entry, "reject")}`, title: "Reject" }])).success;
      } catch { sent = false; }
      if (!sent) {
        // Outside the 24-hour window, for example: the approval stays pending in Studio, and nothing is retried.
        pending.delete(nonce); log("WhatsApp approval prompt failed");
      } else prompted += 1;
    }
    if (approvals.length > 0 && prompted === 0 && !liveButton(run.id)) void watch(client, run, item);
    return approvals.length > 0;
  }

  /**
   * After a decision has landed in Studio: acknowledge it, join the run and deliver its reply once. A step that fails here leaves the
   * decision landed, so a watcher carries the run on instead of dropping the reply.
   */
  async function finish(client: StudioClient, entry: Pending, decision: "approve" | "reject", replyTo: string, display: string) {
    try {
      await say(replyTo, channelApprovalDecidedText(decision, display));
      await proceed(client, entry.run, entry.item, decision);
    } catch { log("WhatsApp approval completion failed"); void watch(client, entry.run, entry.item, decision); }
  }

  async function decide(nonce: string, entry: Pending, decision: "approve" | "reject", replyTo: string, display: string) {
    const client = options.clientFor(entry.item.payload);
    const retry = async () => { entry.inflight = false; await say(replyTo, WHATSAPP_APPROVAL_TEXT.retry); };
    let current: StudioInterrupt | undefined, applied: "approve" | "reject" | undefined;
    try {
      const list = await listInterrupts(client, { runId: entry.run.id, status: "pending" });
      current = list.interrupts.find(value => value.id === entry.interrupt.id);
      if (current !== undefined && (!belongs(current, entry.run) || current.status !== "pending")) throw fault();
      if (current === undefined && entry.attempt !== undefined) {
        // An earlier resolve from this mount may have applied with its response lost: read what Studio recorded.
        const done = await listInterrupts(client, { runId: entry.run.id, status: "resolved" });
        const resolved = done.interrupts.find(value => value.id === entry.interrupt.id);
        if (resolved === undefined || !belongs(resolved, entry.run)) throw fault();
        const recorded = resolved.resolution?.decision;
        applied = recorded === "approve" || recorded === "reject" ? recorded : recorded === "respond" ? "reject" : entry.attempt;
      }
    } catch { await retry(); return; }
    if (applied !== undefined) { entry.decided = true; entry.inflight = false; await finish(client, entry, applied, replyTo, display); return; }
    if (current === undefined) { entry.decided = true; entry.inflight = false; await say(replyTo, WHATSAPP_APPROVAL_TEXT.decided); return; }
    if (stale(entry) || (current.expiresAt !== null && !(Date.parse(current.expiresAt) > Date.now()))) {
      entry.inflight = false; pending.delete(nonce); await say(replyTo, WHATSAPP_APPROVAL_TEXT.expired); return;
    }
    entry.attempt = decision;
    try {
      const resolved = await resolveInterrupt(client, entry.interrupt.id, { decision, ...(decision === "reject" ? { reason: channelDecisionReason("WhatsApp", decision, display) } : {}) },
        // The key covers the decision: a retried Approve replays, and a later Reject is a different request Studio refuses.
        { background: true, idempotencyKey: `whatsapp:${createHash("sha256").update(`${nonce}:${decision}`).digest("hex")}` });
      if (!sameRun(resolved.run, entry.run) || !belongs(resolved.interrupt, entry.run) || resolved.interrupt.id !== entry.interrupt.id || resolved.interrupt.status !== "resolved") throw fault();
    } catch (error) {
      // Serve refused this sender (the step's approvers do not name them): nothing was decided, and the answer is the local check's.
      if (channelApprovalNotAllowed(error)) { delete entry.attempt; entry.inflight = false; await say(replyTo, WHATSAPP_APPROVAL_TEXT.notAllowed); return; }
      await retry(); return;
    }
    entry.decided = true; entry.inflight = false;
    await finish(client, entry, decision, replyTo, display);
  }

  /** Called only for replies from a webhook whose signature the mount has verified, from numbers the mount allows. */
  function interact(replies: readonly WhatsAppButtonReply[]): void {
    for (const reply of replies) {
      if (seen.has(reply.messageId)) continue;
      seen.add(reply.messageId);
      if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value as string);
      const refuse = (text: string) => options.enqueue(options.keyOf(reply.from), () => say(reply.from, text));
      const match = idPattern.exec(reply.buttonId), nonce = match?.[1], entry = nonce === undefined ? undefined : pending.get(nonce);
      if (nonce === undefined || entry === undefined) { refuse(WHATSAPP_APPROVAL_TEXT.expired); continue; }
      const given = match![2]!;
      const decision = sameText(given, mac(entry, "approve")) ? "approve" : sameText(given, mac(entry, "reject")) ? "reject" : undefined;
      if (decision === undefined) { refuse(WHATSAPP_APPROVAL_TEXT.notAllowed); continue; }
      if (stale(entry)) { pending.delete(nonce); refuse(WHATSAPP_APPROVAL_TEXT.expired); continue; }
      if (!options.approvers.includes(reply.from) || reply.from !== entry.waId) { refuse(WHATSAPP_APPROVAL_TEXT.notAllowed); continue; }
      if (entry.decided || entry.inflight) { refuse(WHATSAPP_APPROVAL_TEXT.decided); continue; }
      // Consume synchronously, before any await: simultaneous replies can never both resolve.
      entry.inflight = true;
      // Named by the WhatsApp profile name when the webhook carries one, else by the number.
      const display = channelDisplayName(reply.name, reply.from);
      options.enqueue(options.keyOf(entry.waId), () => decide(nonce, entry, decision, reply.from, display));
    }
  }
  return { post, interact, clear: () => { stopped = true; for (const wake of [...sleepers]) wake(); sleepers.clear(); pending.clear(); seen.clear(); watchers.clear(); deliveries.clear(); delivered.clear(); } };
}
