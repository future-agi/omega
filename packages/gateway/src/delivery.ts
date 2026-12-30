/**
 * Streaming delivery — the shared outbound path for async platforms (Telegram webhook/poll, Slack). It
 * turns one inbound message into a LIVE-updating reply:
 *   1. show a transient "typing…" indicator (best-effort, where the platform supports it);
 *   2. the FIRST progress update sends a placeholder message; each later update EDITS it in place;
 *   3. the final answer edits the streamed message (chunking any overflow into follow-up messages). If that
 *      final edit fails (an adapter answers `success: false`, e.g. a Telegram 429, or throws), the whole
 *      answer is sent as fresh messages instead, so the user is never left with only the placeholder.
 * When the platform can't edit (WhatsApp) or the brain never streams (a single-shot turn), it degrades to a
 * single final message — identical to the pre-streaming behavior. Edits are coalesced (only the latest
 * pending text is applied) so a fast token stream never floods the platform API.
 *
 * The runner is invoked HERE (not by the caller) because streaming needs the `onProgress` hook wired to the
 * adapter during the run. Authorize + dedupe happen inside `runner.handle` BEFORE the brain runs, so a denied
 * or duplicate delivery never sends a spurious placeholder, and the typing indicator starts only from the
 * runner's `onAdmitted` hook, so a stranger or a duplicate never sees the bot typing.
 *
 * The result says whether the platform accepted the reply: `delivered` is false when any final send (or the
 * fallback sends after a failed final edit) answered `success: false`, and `deliveryError` carries the first
 * platform error.
 *
 * No part of a reply is sent twice. With a `dedupeStore` that keeps replies (`createFsGatewayDedupeStore`), the reply stands
 * on disk before its first part goes out and each part is marked before and after its send. A process that takes the message
 * over after a crash sends what is left. A part whose send got no answer may have arrived: it is not sent again, the later
 * ones follow, and one line tells the sender which part may be missing.
 */
import { messagePrefix } from "./chunk.js"; import { buildSessionKey } from "./session-key.js";
import { formatChunks } from "./format/markdown.js";
import { replyLedgerOf, type GatewayReplyRecord, type GatewayRunner } from "./runner.js";
import { sendWithRetry, type SendRetryOptions } from "./send-retry.js";
import type { MessageEvent, PlatformAdapter, SendResult, TurnResult } from "./types.js";

/** Input to `deliverStreaming`. */
export interface DeliverStreamingOptions {
  /** The platform adapter that sends (and, when it can, edits) the reply. */
  readonly adapter: PlatformAdapter;
  /** The runner that handles the message. */
  readonly runner: GatewayRunner;
  /** The inbound message. */
  readonly event: MessageEvent;
  /**
   * Resume and report the chunks of the final reply. Chunks before `start` are skipped (recorded as accepted by a caller
   * that stored `onSent`'s count), and `onSent(count)` runs after each chunk the platform accepted, `count` being how many
   * are now accepted; a throwing `onSent` never stops the reply (the caller reports it). The send stops at the first
   * refused chunk. Chunks accepted after the last recorded count (a crash, or failed records) can go again when resumed.
   */
  readonly progress?: { readonly start: number; readonly onSent: (count: number) => void };
  /**
   * How a final send that fails with `retryable: true` is tried again (see {@link sendWithRetry}). Default: three attempts in
   * all. Only the failed chunk is sent again, and only when the platform answered: after a lost answer (`unanswered`) it may
   * have arrived, so it is not.
   */
  readonly retry?: SendRetryOptions;
  /** Goes on with a reply that was not delivered whole ({@link DeliveryResult.left}): no turn runs, and no part that was accepted or may have arrived is sent again. */
  readonly resume?: GatewayReplyRecord;
}

/** The runner's outcome plus whether the platform accepted the reply. */
export interface DeliveryResult extends TurnResult {
  /**
   * Whether every final message was accepted by the platform, or the sender was told which one may be missing. Absent when
   * there was nothing to send (a duplicate or a silent deny).
   */
  readonly delivered?: boolean;
  /** The first platform error when `delivered` is false. */
  readonly deliveryError?: string;
  /** Where the reply stands when `delivered` is false and a part was accepted or may have arrived: {@link DeliverStreamingOptions.resume} goes on from here. */
  readonly left?: GatewayReplyRecord;
}

/** Where a reply stood when a send threw, by the error. */
const leftAt = new WeakMap<object, GatewayReplyRecord>();
/** The reply that the delivery which threw `error` left; undefined when no part of it went out. Not part of the package's interface. */
export const replyLeftBy = (error: unknown): GatewayReplyRecord | undefined => typeof error === "object" && error !== null ? leftAt.get(error) : undefined;

/** Said once in place of the parts that may be missing. */
function mayBeMissing(open: readonly number[], count: number): string {
  const which = count === 1 ? "My answer" : `Part ${open.map((part) => part + 1).join(", ")} of ${count} of my answer`;
  return `⚠️ ${which} may not have arrived: the connection broke while it was being sent. It is not sent again, so that you do not get it twice. If it is missing, ask me for it.`;
}
/** How often an edit without an answer is made again: the same edit twice is one edit. */
const EDIT_ATTEMPTS = 3;

/** Run the turn and deliver its reply through the adapter, streaming via in-place edits when supported. */
export async function deliverStreaming(options: DeliverStreamingOptions): Promise<DeliveryResult> {
  const { adapter, runner, event } = options;
  const chatId = event.source.chatId;
  const max = adapter.maxMessageLength;
  // The Markdown is chunked first and each chunk formatted (formatChunks), so no tag or entity is cut.
  const format = adapter.formatMessage !== undefined ? (text: string): string => adapter.formatMessage!(text) : undefined;
  const preview = (text: string): string => (format === undefined ? messagePrefix(text, max) : formatChunks(text, max, format)[0] ?? "");
  const canEdit = adapter.edit !== undefined;
  // A threaded inbound message is answered in its thread.
  const sendOptions = event.source.threadId !== undefined ? { threadId: event.source.threadId } : undefined;
  const send = (content: string) =>
    sendOptions !== undefined ? adapter.send(chatId, content, event.messageId, sendOptions) : adapter.send(chatId, content, event.messageId);

  // Best-effort "typing…" while the turn runs, started only once the runner admits the sender.
  const startTyping = (): void => { void Promise.resolve(adapter.typing?.(chatId)).catch(() => undefined); };

  // Coalesced live editing: `latest` holds the newest pending text; ONE pump worker applies it
  // (send-the-placeholder-then-edit). `running` tracks the in-flight pump so the final can await it.
  let messageId: string | undefined;
  let shown = "";
  let latest: string | undefined;
  let running: Promise<void> | undefined;

  const pump = async (): Promise<void> => {
    while (latest !== undefined && latest !== shown) {
      const next = preview(latest);
      latest = undefined;
      if (next.length === 0) { continue; } // no complete character fits in this preview
      if (messageId === undefined) {
        const sent = await send(next);
        messageId = sent.messageId; // may be undefined → later updates just re-send
        shown = next;
      } else if (canEdit) {
        await adapter.edit!(chatId, messageId, next);
        shown = next;
      } else {
        return; // no edit support and a message already exists → stop live updates; the final is sent below
      }
    }
  };
  const kick = (): void => {
    if (running === undefined) {
      running = pump().catch(() => undefined).finally(() => { running = undefined; });
    }
  };

  const onProgress = canEdit
    ? (partial: string): void => { if (partial.length > 0) { latest = partial; kick(); } }
    : undefined;

  const result: TurnResult = options.resume !== undefined ? { status: "ok", sessionKey: buildSessionKey(event.source), reply: options.resume.reply }
    : await runner.handle(event, { onAdmitted: startTyping, ...(onProgress !== undefined ? { onProgress } : {}) });
  // Drain: await any in-flight pump, then apply any last pending text, before the authoritative final.
  await (running ?? Promise.resolve());
  await pump().catch(() => undefined);

  const reply = result.reply;
  if (reply === undefined || reply.length === 0) {
    return result; // duplicate / silently-denied / nothing to say
  }
  const ledger = options.resume === undefined ? replyLedgerOf(event) : undefined;
  const before = options.resume ?? ledger?.left;
  // The parts as they were cut the first time: another version of this package may cut or format them in another way.
  let record: GatewayReplyRecord = before ?? { reply, parts: formatChunks(reply, max, format), ...(messageId !== undefined && canEdit ? { draft: messageId } : {}), accepted: [], open: [] };
  const note = (change: Partial<GatewayReplyRecord>): void => { record = { ...record, ...change }; ledger?.keep(record); };
  if (before === undefined) ledger?.keep(record);
  const { parts } = record;
  let deliveryError: string | undefined;
  let delivered = true;
  const resumeAt = Math.max(0, Math.floor(options.progress?.start ?? 0)), report = (count: number): void => { try { options.progress?.onSent(count); } catch { /* the caller reports it */ } };
  const accept = (part: number, id: string | undefined): void => {
    note({ accepted: [...record.accepted.filter((one) => one.part !== part), { part, ...(id !== undefined ? { messageId: id } : {}) }], open: record.open.filter((one) => one !== part) });
    report(part + 1);
  };
  /** One request, again only while the platform answers that it did not take the message. */
  const request = async (attempt: () => Promise<SendResult>): Promise<SendResult> => {
    let last: SendResult | undefined;
    await sendWithRetry(async () => { last = await attempt(); return last.unanswered === true ? { ...last, retryable: false } : last; }, options.retry);
    return last!;
  };
  // Sends one part (counted from 0); false ends the reply: the platform refused it, or two in a row got no answer.
  let lastUnanswered = -2;
  const sendPart = async (part: number): Promise<boolean> => {
    if (part < resumeAt || record.open.includes(part) || record.accepted.some((one) => one.part === part)) return true; // sent before, or it may have been
    note({ open: [...record.open, part] });
    const sent = await request(() => send(parts[part]!));
    if (sent.success === true) { accept(part, sent.messageId); return true; }
    deliveryError ??= sent.error ?? "the platform did not accept the message";
    if (sent.unanswered === true) {
      report(part + 1); // it stays open
      const isDown = lastUnanswered === part - 1;
      lastUnanswered = part;
      if (!isDown) return true;
    } else note({ open: record.open.filter((one) => one !== part) });
    delivered = false;
    return false;
  };
  try {
    const draft = canEdit ? record.draft : undefined;
    if (draft !== undefined && resumeAt === 0 && !record.accepted.some((one) => one.part === 0)) {
      // Finalize the streamed message to the first chunk; any overflow rides as follow-up messages. A failed
      // final edit (success:false or a throw) sends EVERY chunk fresh, so the answer is never lost.
      note({ open: [...record.open.filter((one) => one !== 0), 0] });
      let edited: SendResult = { success: false };
      try {
        for (let made = 1; made <= EDIT_ATTEMPTS; made += 1) {
          edited = await adapter.edit!(chatId, draft, parts[0]!);
          if (edited.unanswered !== true) break;
        }
      } catch { /* fall through to sends */ }
      if (edited.success) accept(0, draft);
      else if (edited.unanswered === true) { deliveryError ??= edited.error; lastUnanswered = 0; report(1); }
      else { const { draft: _gone, ...fresh } = record; record = fresh; note({ open: record.open.filter((one) => one !== 0) }); }
    }
    for (let part = 0; part < parts.length; part += 1) {
      if (!(await sendPart(part))) break;
    }
    if (delivered && record.open.length > 0 && record.told !== true) {
      const told = await request(() => send(preview(mayBeMissing(record.open, parts.length))));
      if (told.success === true) note({ told: true });
      else { delivered = false; deliveryError ??= told.error ?? "the platform did not accept the message"; }
    }
  } catch (error) {
    if (typeof error === "object" && error !== null && (record.accepted.length > 0 || record.open.length > 0)) leftAt.set(error, record);
    throw error;
  }
  if (delivered) return { ...result, delivered };
  return { ...result, delivered, ...(deliveryError !== undefined ? { deliveryError } : {}), ...(record.accepted.length > 0 || record.open.length > 0 ? { left: record } : {}) };
}
