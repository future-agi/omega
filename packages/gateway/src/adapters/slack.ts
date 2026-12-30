/**
 * Slack (Events API) platform adapter. It exercises two generalizations of the gateway framework with ZERO
 * core edits:
 *   - AUTH: Slack signs `v0=HMAC-SHA256(signing_secret, "v0:{timestamp}:{raw_body}")` in `X-Slack-Signature`,
 *     with `X-Slack-Request-Timestamp` for replay protection — so it needs TWO headers, which the registry's
 *     header-accessor `verify` provides ({@link verifySlackSignature}).
 *   - HANDSHAKE: Slack's one-time `url_verification` POST must echo back the `challenge`, which the registry's
 *     `intercept` hook returns directly ({@link slackUrlVerificationIntercept}).
 * Inbound is a `message` or `app_mention` event; outbound is `chat.postMessage`. HTTP is injected for offline tests.
 */
import { retryAfterMs, transientStatus } from "./send-failure.js";
import { hmacSha256Hex, verifySecretToken } from "../signature.js";
import { toSlackMrkdwn } from "../format/markdown.js"; import { noAnswer } from "../send-retry.js";
import type { GatewayWebhookResult, HeaderAccessor } from "../webhook-registry.js";
import type { InboundAttachment, MessageEvent, PlatformAdapter, SendResult } from "../types.js";

/** Platform id of the Slack adapter. */
export const SLACK_PLATFORM = "slack";
/** The header Slack sends its request signature in. */
export const SLACK_SIGNATURE_HEADER = "x-slack-signature";
/** The header Slack sends the request timestamp in. */
export const SLACK_TIMESTAMP_HEADER = "x-slack-request-timestamp";
/** Replay window: reject a signed request whose timestamp is older/newer than this (Slack's guidance: 5 min). */
export const SLACK_REPLAY_WINDOW_SEC = 300;
const SLACK_MAX_MESSAGE_LENGTH = 3900;

/**
 * Verify Slack's `v0` request signature (timestamp + HMAC over `v0:{ts}:{body}`), rejecting a stale timestamp
 * (replay). `now` (ms epoch) is injectable for deterministic tests. Fail-closed on any missing/invalid input.
 */
export function verifySlackSignature(secret: string, rawBody: string, header: HeaderAccessor, now: number = Date.now()): boolean {
  if (secret.length === 0) {
    return false;
  }
  const ts = header(SLACK_TIMESTAMP_HEADER);
  const sig = header(SLACK_SIGNATURE_HEADER);
  if (ts === undefined || sig === undefined) {
    return false;
  }
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(now / 1000 - tsNum) > SLACK_REPLAY_WINDOW_SEC) {
    return false;
  }
  const expected = `v0=${hmacSha256Hex(secret, `v0:${ts}:${rawBody}`)}`;
  return verifySecretToken(expected, sig); // constant-time string equality
}

/** Slack's setup handshake: an `url_verification` POST must echo the `challenge`. Returns undefined otherwise. */
export function slackUrlVerificationIntercept(rawBody: string): GatewayWebhookResult | undefined {
  try {
    const body = JSON.parse(rawBody) as { type?: string; challenge?: string };
    if (body.type === "url_verification" && typeof body.challenge === "string") {
      return { status: 200, body: { challenge: body.challenge } };
    }
  } catch {
    // not JSON → not a handshake; let decode handle/Reject it
  }
  return undefined;
}

interface SlackEnvelope {
  readonly type?: string;
  readonly event?: {
    readonly type?: string;
    readonly subtype?: string;
    readonly bot_id?: string;
    readonly user?: string;
    readonly channel?: string;
    readonly channel_type?: string;
    readonly text?: string;
    readonly ts?: string;
    readonly thread_ts?: string;
    readonly files?: unknown;
  };
}

// Slack sends at most 10 files per message; read a few more so a host can still refuse an oversized batch.
const SLACK_MAX_FILES_READ = 16;
const slackString = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
/** The files of an event as references; a file with no download URL stays, with an empty URL, so the host can refuse it. */
function slackAttachments(files: unknown): readonly InboundAttachment[] {
  if (!Array.isArray(files)) return [];
  return files.slice(0, SLACK_MAX_FILES_READ).map((value): InboundAttachment => {
    const file = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
    const name = slackString(file.name), mimeType = slackString(file.mimetype);
    return { url: slackString(file.url_private_download) ?? "", ...(name === undefined ? {} : { name }), ...(mimeType === undefined ? {} : { mimeType }),
      ...(typeof file.size === "number" && Number.isFinite(file.size) && file.size >= 0 ? { size: file.size } : {}), auth: "bot" };
  });
}

/**
 * Decode a Slack `event_callback` into a {@link MessageEvent}. Returns undefined for anything that isn't a
 * user text or file message or app mention — including BOT messages (`bot_id`, which would otherwise loop) and message
 * subtypes (edits/joins). `channel_type` "im" is a DM; everything else is a group/channel.
 */
export function decodeSlackEvent(rawBody: string): MessageEvent | undefined {
  const envelope = JSON.parse(rawBody) as SlackEnvelope;
  if (envelope.type !== "event_callback") {
    return undefined;
  }
  const e = envelope.event;
  if (
    e === undefined || (e.type !== "message" && e.type !== "app_mention") || (e.subtype !== undefined && e.subtype !== "file_share") ||
    e.bot_id !== undefined || typeof e.text !== "string" || typeof e.channel !== "string" || typeof e.user !== "string"
  ) {
    return undefined;
  }
  const attachments = slackAttachments(e.files);
  if (e.text.length === 0 && attachments.length === 0) {
    return undefined;
  }
  const chatType = e.channel_type === "im" ? "dm" : e.channel_type === "channel" ? "channel" : "group";
  return {
    source: {
      platform: SLACK_PLATFORM,
      chatId: e.channel,
      userId: e.user,
      chatType,
      ...(e.thread_ts !== undefined ? { threadId: e.thread_ts } : {})
    },
    text: e.text,
    ...(e.ts !== undefined ? { messageId: e.ts } : {}),
    ...(attachments.length > 0 ? { attachments } : {})
  };
}

/** Retry hints of a refused call: a throttle (429 or `ratelimited`) or a server error is retryable; Retry-After is the wait. */
function failure(res: Response, error: string | undefined): { retryable: boolean; retryAfterMs?: number } {
  const wait = retryAfterMs(res.headers);
  return { retryable: transientStatus(res.status) || error === "ratelimited", ...(wait !== undefined ? { retryAfterMs: wait } : {}) };
}

/** Arguments of `startStream`. */
export interface SlackStartStreamArgs {
  readonly thread_ts?: string;
  readonly recipient_user_id?: string;
  readonly recipient_team_id?: string;
  readonly markdown_text: string;
}

/** Options for `createSlackAdapter`. */
export interface SlackAdapterOptions {
  /** The bot token, sent as a bearer token. */
  readonly botToken: string;
  /** `fetch` for the Slack API. Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /**
   * How the agent's Markdown is sent. `"markdown"` converts it to Slack mrkdwn through `formatMessage` and escapes `&`, `<`
   * and `>`, so the agent's text cannot mention anyone or broadcast; `"plain"` sends text as it is. Defaults to `"markdown"`.
   */
  readonly format?: "markdown" | "plain";
}

/** Tags a final (not retryable) failure of a file upload: a missing scope or token type is `permission`, anything else `upload`. */
function refusal(result: SendResult): SendResult {
  if (result.success || result.retryable === true) return result;
  return { ...result, refusal: result.error === "missing_scope" || result.error === "not_allowed_token_type" ? "permission" : "upload" };
}

/** The outbound Slack transport (`chat.postMessage`); a reply to a threaded message goes to its thread (`thread_ts`). */
export function createSlackAdapter(options: SlackAdapterOptions): PlatformAdapter & {
  /** Add a reaction (scope `reactions:write`) to a message. Resolves false on any failure, or after 5 seconds without an answer; never throws. */
  addReaction(chatId: string, ts: string, name: string): Promise<boolean>;
  /** Remove a reaction this bot added. Resolves false on any failure, or after 5 seconds without an answer; never throws. */
  removeReaction(chatId: string, ts: string, name: string): Promise<boolean>;
  /** Set or clear (empty string) an assistant thread's status line (`assistant.threads.setStatus`, https://docs.slack.dev/reference/methods/assistant.threads.setStatus/). Resolves false on any failure, or after 5 seconds without an answer; it does not throw. */
  setThreadStatus(chatId: string, threadTs: string, status: string): Promise<boolean>;
  /** Open a native streaming reply (`chat.startStream`, scope `chat:write`). In a channel, Slack needs `recipient_user_id` and `recipient_team_id`. Returns the stream message ts as `messageId`. */
  startStream(chatId: string, args: SlackStartStreamArgs): Promise<SendResult>;
  /** Append markdown to an open stream (`chat.appendStream`). Returns the stream message ts as `messageId`. */
  appendStream(chatId: string, ts: string, markdownText: string): Promise<SendResult>;
  /**
   * Close a stream (`chat.stopStream`). `markdownTail` is the text still to show, appended as the stream closes (the documented
   * `markdown_text`, at most 12,000 characters). Returns the stream message ts as `messageId`.
   */
  stopStream(chatId: string, ts: string, markdownTail?: string): Promise<SendResult>;
  /** Delete a message the app posted (`chat.delete`, https://docs.slack.dev/reference/methods/chat.delete/). Returns the ts as `messageId`. */
  deleteMessage(chatId: string, ts: string): Promise<SendResult>;
} {
  const doFetch = options.fetch ?? fetch;
  const call = async (method: string, body: Record<string, unknown>): Promise<boolean> => {
    try {
      const res = await doFetch(`https://slack.com/api/${method}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${options.botToken}` },
        body: JSON.stringify(body)
      });
      return ((await res.json()) as { ok?: boolean }).ok === true;
    } catch { return false; }
  };
  const stream = async (method: string, body: Record<string, unknown>, fallbackTs?: string): Promise<SendResult> => {
    try {
      const res = await doFetch(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${options.botToken}` },
        body: JSON.stringify(body)
      });
      const json = (await res.json()) as { ok?: boolean; ts?: string; error?: string };
      if (json.ok === true) {
        const ts = json.ts ?? fallbackTs;
        return { success: true, ...(ts !== undefined ? { messageId: ts } : {}) };
      }
      return { success: false, ...(json.error !== undefined ? { error: json.error } : {}), ...failure(res, json.error) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error), retryable: true };
    }
  };
  return {
    startStream: (chatId, args) => stream("chat.startStream", {
      channel: chatId,
      ...(args.thread_ts !== undefined ? { thread_ts: args.thread_ts } : {}),
      ...(args.recipient_user_id !== undefined ? { recipient_user_id: args.recipient_user_id } : {}),
      ...(args.recipient_team_id !== undefined ? { recipient_team_id: args.recipient_team_id } : {}),
      markdown_text: args.markdown_text
    }),
    appendStream: (chatId, ts, markdownText) => stream("chat.appendStream", { channel: chatId, ts, markdown_text: markdownText }, ts),
    stopStream: (chatId, ts, markdownTail) => stream("chat.stopStream", { channel: chatId, ts, ...(markdownTail !== undefined && markdownTail !== "" ? { markdown_text: markdownTail } : {}) }, ts),
    deleteMessage: (chatId, ts) => stream("chat.delete", { channel: chatId, ts }, ts),
    addReaction: (chatId, ts, name) => call("reactions.add", { channel: chatId, timestamp: ts, name }),
    removeReaction: (chatId, ts, name) => call("reactions.remove", { channel: chatId, timestamp: ts, name }),
    setThreadStatus: (chatId, threadTs, status) => call("assistant.threads.setStatus", { channel_id: chatId, thread_ts: threadTs, status }),
    platform: SLACK_PLATFORM,
    maxMessageLength: SLACK_MAX_MESSAGE_LENGTH,
    ...(options.format !== "plain" ? { formatMessage: toSlackMrkdwn } : {}),
    async send(chatId, content, _replyTo, sendOptions): Promise<SendResult> { let answered = false;
      try {
        const threadTs = sendOptions?.threadId;
        const res = await doFetch("https://slack.com/api/chat.postMessage", {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${options.botToken}` },
          body: JSON.stringify({ channel: chatId, text: content, ...(threadTs !== undefined ? { thread_ts: threadTs } : {}) })
        });
        const json = (await res.json()) as { ok?: boolean; ts?: string; error?: string }; answered = true;
        if (json.ok === true) {
          return { success: true, ...(json.ts !== undefined ? { messageId: json.ts } : {}) };
        }
        return { success: false, ...(json.error !== undefined ? { error: json.error } : {}), ...failure(res, json.error) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error), ...(answered ? { retryable: true } : noAnswer(error)) };
      }
    },
    /**
     * Upload one file into the reply's thread (scope `files:write`): `files.getUploadURLExternal` (form-encoded, as Slack
     * requires), the bytes POSTed to the returned `upload_url` (only an https URL on files.slack.com, sent without the token),
     * then `files.completeUploadExternal` with `channel_id` and `thread_ts`. A `caption` goes as its `initial_comment`, the message
     * text Slack shows with the file, so the text and the file arrive as one post.
     */
    async sendFile(chatId, file, _replyTo, sendOptions): Promise<SendResult> {
      try {
        const auth = { authorization: `Bearer ${options.botToken}` };
        const ticketRes = await doFetch("https://slack.com/api/files.getUploadURLExternal", {
          method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...auth },
          body: new URLSearchParams({ filename: file.filename, length: String(file.data.byteLength) }).toString()
        });
        const ticket = (await ticketRes.json()) as { ok?: boolean; upload_url?: unknown; file_id?: unknown; error?: string };
        if (ticket.ok !== true) return refusal({ success: false, ...(ticket.error !== undefined ? { error: ticket.error } : {}), ...failure(ticketRes, ticket.error) });
        let target: URL | undefined;
        try { target = typeof ticket.upload_url === "string" ? new URL(ticket.upload_url) : undefined; } catch { target = undefined; }
        // Fail closed on an answer without the fields Slack documents; the bytes never go anywhere but Slack's upload host.
        if (target === undefined || target.protocol !== "https:" || target.hostname !== "files.slack.com" || typeof ticket.file_id !== "string" || ticket.file_id === "") {
          return refusal({ success: false, error: "Slack upload ticket refused", retryable: false });
        }
        const uploadRes = await doFetch(target.href, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(file.data), redirect: "error" });
        await uploadRes.body?.cancel();
        if (uploadRes.status !== 200) return refusal({ success: false, error: "Slack upload failed", ...failure(uploadRes, undefined) });
        const threadTs = sendOptions?.threadId;
        const doneRes = await doFetch("https://slack.com/api/files.completeUploadExternal", {
          method: "POST", headers: { "content-type": "application/json; charset=utf-8", ...auth },
          body: JSON.stringify({ files: [{ id: ticket.file_id, title: file.filename }], channel_id: chatId, ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
            ...(typeof sendOptions?.caption === "string" && sendOptions.caption !== "" ? { initial_comment: sendOptions.caption } : {}) })
        });
        const done = (await doneRes.json()) as { ok?: boolean; error?: string };
        if (done.ok === true) return { success: true };
        return refusal({ success: false, ...(done.error !== undefined ? { error: done.error } : {}), ...failure(doneRes, done.error) });
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error), retryable: true };
      }
    },
    async edit(chatId, messageId, content): Promise<SendResult> { let answered = false;
      try {
        const res = await doFetch("https://slack.com/api/chat.update", {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${options.botToken}` },
          body: JSON.stringify({ channel: chatId, ts: messageId, text: content })
        });
        const json = (await res.json()) as { ok?: boolean; ts?: string; error?: string }; answered = true;
        if (json.ok === true) {
          return { success: true, messageId: json.ts ?? messageId };
        }
        return { success: false, ...(json.error !== undefined ? { error: json.error } : {}), ...failure(res, json.error) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error), ...(answered ? { retryable: true } : noAnswer(error)) };
      }
    }
  };
}
