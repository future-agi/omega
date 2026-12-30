import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CHANNEL_APPROVED_FAILED, CHANNEL_DENIED, runReply } from "./channel-send.js";
import { CHANNEL_DISPLAY_FALLBACK, channelApprovalDecidedText, channelApprovalNotAllowed, channelApprovalPrompt, channelApprovalRecord, channelDecisionReason, channelDisplayName } from "./channel-approval-text.js";
import type { MessageEvent } from "@omega/gateway";
import { listInterrupts, resolveInterrupt, type StudioClient, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";

/** The refusal texts a clicker can see. Fixed and value-free: never a Studio error, callback data or user text. */
export const TELEGRAM_APPROVAL_ANSWERS = Object.freeze({
  notAllowed: "Not allowed", expired: "Expired", decided: "Already decided", retry: "Try again", done: "Done"
});

const fault = () => new Error("Telegram channel operation failed");
// Capture exec itself, as the Teams approvals do: a later patch of RegExp.prototype.exec cannot change the parse.
const dataExec = RegExp.prototype.exec.bind(/^([ar])([A-Za-z0-9_-]{16})([A-Za-z0-9_-]{22})$/);
const own = (value: unknown, key: PropertyKey): unknown => {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
};
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const sameRun = (value: StudioRunView, run: StudioRunView) => value.id === run.id && value.entryId === run.entryId && value.threadId === run.threadId;
const expired = (item: StudioInterrupt) => item.expiresAt !== null && !(Date.parse(item.expiresAt) > Date.now());
// A first name is the clicker's own text; channelDisplayName keeps it to one short printable line.
const nameOf = channelDisplayName;

export interface TelegramApprovalConfig {
  readonly deploymentId: string; readonly entryId: string; readonly approvers?: readonly string[];
}
/** What the mount hands over for one admitted message whose run is waiting. */
export interface TelegramApprovalContext { readonly payload: MessageEvent }
interface ApprovalOptions<Item extends TelegramApprovalContext> {
  /** A Studio client whose requests carry the channel principal `channel:telegram:<botId>:<userId>`. */
  readonly clientFor: (userId: string) => StudioClient;
  /** One Bot API call over the mount's own transport; resolves the parsed `result`, rejects with a fixed error. */
  readonly call: (method: string, body: Record<string, unknown>) => Promise<{ readonly message_id?: number } | undefined>;
  readonly deliver: (item: Item, output: unknown) => Promise<void>;
  /** The run once it has ended or waits at an approval, or undefined when it waits for a decision on a tool call: the mount carries it on. */
  readonly join: (client: StudioClient, runId: string, item: Item) => Promise<StudioRunView | undefined>;
  /** The sender of the admission that started this run (its requester), or undefined when no admission of this mount did. */
  readonly requester: (item: Item, run: StudioRunView) => string | undefined;
  /** Retry the admitted item's recovery with backoff until its reply is delivered: a decision has landed in Studio. */
  readonly retry: (item: Item) => void;
  readonly enqueue: (key: string, work: () => Promise<void>) => void;
  readonly unavailable: () => boolean;
  readonly draining: () => boolean;
}
interface Pending<Item> {
  readonly interrupt: StudioInterrupt; readonly run: StudioRunView; readonly item: Item; readonly key: string;
  readonly chatId: string; readonly messageId: number; readonly text: string; readonly approvers: readonly string[];
  readonly keyboard: { readonly text: string; readonly callback_data: string }[];
  busy: boolean;
}
export type TelegramCallbackOutcome = "ignored" | "answered";

/** Telegram UI only: Studio owns the interrupt, its authorization and the resumption of the original run. */
export function createTelegramApprovals<Item extends TelegramApprovalContext>(
  config: TelegramApprovalConfig, botId: string, secretToken: string, options: ApprovalOptions<Item>
) {
  // Keyed per mount from the webhook secret, never the bot token. Pending prompts are process-local, so after a restart every
  // old button answers "Expired" even though the key itself is stable.
  const macKey = createHmac("sha256", secretToken).update(JSON.stringify(["omega:telegram:approvals:v1", config.deploymentId, config.entryId, botId])).digest();
  const pending = new Map<string, Pending<Item>>(), decided = new Set<string>();
  const remember = (nonce: string) => { decided.add(nonce); if (decided.size > 1024) decided.delete(decided.values().next().value!); };
  const mac = (nonce: string, decision: "approve" | "reject", p: { interrupt: StudioInterrupt; run: StudioRunView; chatId: string }) =>
    createHmac("sha256", macKey).update(JSON.stringify([p.interrupt.id, decision, p.run.id, p.run.threadId, p.chatId, config.entryId, nonce]))
      .digest().subarray(0, 16).toString("base64url");
  const answer = async (id: string, text: string) => { try { await options.call("answerCallbackQuery", { callback_query_id: id, text }); } catch { /* a stale id is harmless */ } };
  const edit = async (p: Pending<Item>, text: string, keyboard: boolean) => {
    await options.call("editMessageText", { chat_id: p.chatId, message_id: p.messageId, text,
      ...(keyboard ? { reply_markup: { inline_keyboard: [p.keyboard] } } : {}) });
  };

  async function complete(item: Item, rejected: boolean) {
    // The fixed text is committed before it is sent; recovery never needs a Studio error or output value.
    await options.deliver(item, rejected ? CHANNEL_DENIED : CHANNEL_APPROVED_FAILED);
    if (!rejected) throw fault();
  }

  /** Posts a card for each pending approval of a waiting run. True when this handled the run (the mount must not deliver). */
  async function post(client: StudioClient, run: StudioRunView, item: Item, key: string): Promise<boolean> {
    const terminal = run.status === "failed" || run.status === "refused" || run.status === "cancelled";
    if (!terminal && run.status !== "waiting" && run.status !== "interrupted") return false;
    if (options.unavailable() || run.entryId !== config.entryId || !run.threadId) throw fault();
    const status = terminal ? "resolved" : "pending";
    const list = await listInterrupts(client, { runId: run.id, status });
    const approvals = list.interrupts.filter(value => value.status === status && value.kind === "approval" &&
      value.decisions.includes("approve") && value.decisions.includes("reject"));
    for (const interrupt of approvals) {
      if (!interrupt.id || interrupt.runId !== run.id || interrupt.entryId !== config.entryId || interrupt.threadId !== run.threadId || (!terminal && expired(interrupt))) throw fault();
    }
    if (terminal) {
      // A restart may have lost the click after Studio resolved it but before any reply was committed.
      const last = approvals.filter(value => value.resolution?.decision === "approve" || value.resolution?.decision === "reject" || value.resolution?.decision === "respond")
        .sort((a, b) => Date.parse(b.resolution!.resolvedAt) - Date.parse(a.resolution!.resolvedAt))[0];
      if (!last) return false;
      await complete(item, last.resolution!.decision !== "approve");
      return true;
    }
    const event = item.payload, topic = Object.hasOwn(event.source, "threadId") ? event.source.threadId : undefined;
    // Default to the run's requester, never the sender of whichever later message reached this run.
    const requester = config.approvers === undefined ? options.requester(item, run) : undefined;
    const approvers = config.approvers ?? (requester === undefined ? [] : [requester]);
    // Who may decide: the requester by the name their message carried, any other approver by id.
    const deciders = approvers.map(id => id === event.source.userId ? channelDisplayName(event.source.userName, id) : id);
    for (const interrupt of approvals) {
      // A second parallel approval must not re-post an earlier, still-pending card.
      if ([...pending.values()].some(value => value.run.id === run.id && value.interrupt.id === interrupt.id)) continue;
      const nonce = randomBytes(12).toString("base64url"), chatId = event.source.chatId;
      const base = { interrupt, run, chatId };
      const keyboard = [{ text: "Approve", callback_data: `a${nonce}${mac(nonce, "approve", base)}` },
        { text: "Reject", callback_data: `r${nonce}${mac(nonce, "reject", base)}` }];
      const text = channelApprovalPrompt(channelApprovalRecord(interrupt, approvers, "telegram"), deciders, 3500, { deny: "Reject" }).text;
      const sent = await options.call("sendMessage", { chat_id: chatId, text, ...(topic === undefined ? {} : { message_thread_id: Number(topic) }),
        reply_markup: { inline_keyboard: [keyboard] } });
      if (!integer(sent?.message_id)) throw fault();
      pending.set(nonce, { interrupt, run, item, key, chatId, messageId: sent.message_id, text, keyboard, busy: false, approvers });
    }
    return approvals.length > 0;
  }

  /** Join the run after its approval was decided and send what it ended with; `decision` is unknown when Studio decided first. */
  async function proceed(client: StudioClient, p: Pending<Item>, decision?: "approve" | "reject") {
    const joined = await options.join(client, p.run.id, p.item);
    if (joined === undefined) return;
    if (!sameRun(joined, p.run)) throw fault();
    if ((joined.status === "failed" || joined.status === "refused" || joined.status === "cancelled") && decision !== undefined) { await complete(p.item, decision === "reject"); return; }
    if (await post(client, joined, p.item, p.key)) return;
    if (joined.status !== "succeeded") throw fault();
    await options.deliver(p.item, runReply(joined));
  }

  async function decide(nonce: string, p: Pending<Item>, queryId: string, userId: string, firstName: string, decision: "approve" | "reject") {
    const restore = async () => { p.busy = false; await answer(queryId, TELEGRAM_APPROVAL_ANSWERS.retry); };
    const client = options.clientFor(userId);
    let state: "open" | "decided" | "expired";
    try {
      // Studio must still show this approval pending for this run, thread and entry.
      const list = await listInterrupts(client, { runId: p.run.id, status: "pending" });
      const live = list.interrupts.find(value => value.id === p.interrupt.id);
      state = !live || live.status !== "pending" || live.runId !== p.run.id || live.entryId !== config.entryId || live.threadId !== p.run.threadId
        ? "decided" : expired(live) ? "expired" : "open";
    } catch { await restore(); return; }
    if (state === "expired") { pending.delete(nonce); await answer(queryId, TELEGRAM_APPROVAL_ANSWERS.expired); return; }
    if (state === "decided") {
      // Studio decided first: say so, then still carry the run's result to the chat, which no one else would.
      pending.delete(nonce); remember(nonce); await answer(queryId, TELEGRAM_APPROVAL_ANSWERS.decided);
      await proceed(client, p).catch(() => options.retry(p.item)); return;
    }
    let resolved;
    try {
      resolved = await resolveInterrupt(client, p.interrupt.id, { decision, ...(decision === "reject" ? { reason: channelDecisionReason("Telegram", decision, firstName) } : {}) },
        { background: true, idempotencyKey: `telegram:${createHash("sha256").update(`${nonce}:${decision}`).digest("hex")}` });
    } catch (error) {
      // A failed resolve gives the buttons back, so the click can be tried again. Serve refusing this clicker (the step's
      // approvers do not name them) gets the same answer as the local approvers check.
      if (channelApprovalNotAllowed(error)) { p.busy = false; await answer(queryId, TELEGRAM_APPROVAL_ANSWERS.notAllowed); }
      else await restore();
      await edit(p, p.text, true).catch(() => undefined); return;
    }
    pending.delete(nonce); remember(nonce);
    if (!sameRun(resolved.run, p.run) || resolved.interrupt.id !== p.interrupt.id || resolved.interrupt.runId !== p.run.id ||
      resolved.interrupt.entryId !== config.entryId || resolved.interrupt.threadId !== p.run.threadId || resolved.interrupt.status !== "resolved") throw fault();
    // The decision has landed: a failed card edit never blocks the reply, and a failed continuation is retried, not dropped.
    await Promise.all([
      (async () => {
        await answer(queryId, TELEGRAM_APPROVAL_ANSWERS.done);
        await edit(p, channelApprovalDecidedText(decision, firstName), false).catch(() => undefined);
      })(),
      proceed(client, p, decision).catch(() => options.retry(p.item))
    ]);
  }

  /**
   * One verified-chat callback_query. Every refusal answers with a fixed text and changes nothing; an honoured click is claimed
   * synchronously, so a replay or a simultaneous second click can never resolve twice.
   */
  async function interact(update: unknown): Promise<TelegramCallbackOutcome> {
    const query = own(update, "callback_query");
    if (query === undefined) return "ignored";
    const id = own(query, "id"), from = own(query, "from"), userRaw = own(from, "id"), data = own(query, "data");
    const message = own(query, "message"), chatRaw = own(own(message, "chat"), "id"), messageRaw = own(message, "message_id");
    if (typeof id !== "string" || id === "") return "answered";
    if (!integer(userRaw) || userRaw <= 0 || !integer(chatRaw) || !integer(messageRaw) || typeof data !== "string") { await answer(id, TELEGRAM_APPROVAL_ANSWERS.expired); return "answered"; }
    const match = dataExec(data);
    if (!match) { await answer(id, TELEGRAM_APPROVAL_ANSWERS.expired); return "answered"; }
    const nonce = match[2]!, decision = match[1] === "a" ? "approve" : "reject", userId = String(userRaw);
    const p = pending.get(nonce);
    if (!p) { await answer(id, decided.has(nonce) ? TELEGRAM_APPROVAL_ANSWERS.decided : TELEGRAM_APPROVAL_ANSWERS.expired); return "answered"; }
    const expect = Buffer.from(mac(nonce, decision, p)), got = Buffer.from(match[3]!);
    if (expect.length !== got.length || !timingSafeEqual(expect, got) || !p.approvers.includes(userId) ||
      p.chatId !== String(chatRaw) || p.messageId !== messageRaw) { await answer(id, TELEGRAM_APPROVAL_ANSWERS.notAllowed); return "answered"; }
    if (expired(p.interrupt)) { pending.delete(nonce); await answer(id, TELEGRAM_APPROVAL_ANSWERS.expired); return "answered"; }
    if (p.busy) { await answer(id, TELEGRAM_APPROVAL_ANSWERS.decided); return "answered"; }
    // Claim before any await below this line: a replay or simultaneous second click finds the claim.
    p.busy = true;
    const firstName = nameOf(own(from, "first_name"), CHANNEL_DISPLAY_FALLBACK);
    options.enqueue(p.key, () => decide(nonce, p, id, userId, firstName, decision));
    return "answered";
  }
  return { post, interact, clear: () => { pending.clear(); decided.clear(); } };
}
