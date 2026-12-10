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
 */
import { messagePrefix } from "./chunk.js";
import { formatChunks } from "./format/markdown.js";
import type { GatewayRunner } from "./runner.js";
import { sendWithRetry, type SendRetryOptions } from "./send-retry.js";
import type { MessageEvent, PlatformAdapter, TurnResult } from "./types.js";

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
   * Retry a final send that fails with `retryable: true` (see {@link sendWithRetry}). Off when absent, so a caller opts in;
   * only the failed chunk is sent again, so a chunk the platform took before the failure (a lost answer) can arrive twice.
   */
  readonly retry?: SendRetryOptions;
}

/** The runner's outcome plus whether the platform accepted the reply. */
export interface DeliveryResult extends TurnResult {
  /**
   * Whether every final message was accepted by the platform. Absent when there was nothing to send (a
   * duplicate or a silent deny).
   */
  readonly delivered?: boolean;
  /** The first platform error when `delivered` is false. */
  readonly deliveryError?: string;
}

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

  const result = await runner.handle(event, { onAdmitted: startTyping, ...(onProgress !== undefined ? { onProgress } : {}) });
  // Drain: await any in-flight pump, then apply any last pending text, before the authoritative final.
  await (running ?? Promise.resolve());
  await pump().catch(() => undefined);

  const reply = result.reply;
  if (reply === undefined || reply.length === 0) {
    return result; // duplicate / silently-denied / nothing to say
  }
  const chunks = formatChunks(reply, max, format);
  let deliveryError: string | undefined;
  let delivered = true;
  const resumeAt = Math.max(0, Math.floor(options.progress?.start ?? 0)), record = (count: number): void => { try { options.progress?.onSent(count); } catch { /* the caller reports it */ } };
  // Sends chunk `index` (0-based); false when the platform refused it, which ends the reply.
  const sendChunk = async (chunk: string, index: number): Promise<boolean> => {
    if (index < resumeAt) return true; // accepted before a restart
    const sent = await (options.retry === undefined ? send(chunk) : sendWithRetry(() => send(chunk), options.retry));
    if (sent.success !== true) {
      delivered = false;
      deliveryError ??= sent.error ?? "the platform did not accept the message";
      return false;
    }
    record(index + 1);
    return true;
  };
  if (messageId !== undefined && canEdit) {
    // Finalize the streamed message to the first chunk; any overflow rides as follow-up messages. A failed
    // final edit (success:false or a throw) sends EVERY chunk fresh, so the answer is never lost.
    let edited = false;
    try { edited = (await adapter.edit!(chatId, messageId, chunks[0]!)).success; } catch { /* fall through to sends */ }
    if (edited) record(1);
    for (let index = edited ? 1 : 0; index < chunks.length; index += 1) {
      if (!(await sendChunk(chunks[index]!, index))) break;
    }
  } else {
    // No streamed message (single-shot turn, or no edit support) → send the reply fresh.
    for (let index = 0; index < chunks.length; index += 1) {
      if (!(await sendChunk(chunks[index]!, index))) break;
    }
  }
  return { ...result, delivered, ...(deliveryError !== undefined ? { deliveryError } : {}) };
}
