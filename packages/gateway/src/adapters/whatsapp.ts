/**
 * WhatsApp Cloud API (Meta) platform adapter. It exercises the LAST two framework generalizations:
 *   - AUTH: Meta signs `sha256=HMAC-SHA256(app_secret, raw_body)` in `X-Hub-Signature-256` — the SAME scheme
 *     as GitHub, so the default {@link verifyHmacSignature} works, just off that header ({@link verifyWhatsAppSignature}).
 *   - GET HANDSHAKE: to REGISTER the webhook Meta sends `GET ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`
 *     and expects the challenge echoed as PLAIN TEXT — the registry's `verifyChallenge` hook + the result's
 *     `text` field ({@link whatsAppChallenge}).
 * Inbound is a `messages` change; outbound is the Cloud API `/messages` send (needs a phone-number id).
 */
import { retryAfterMs, transientStatus } from "./send-failure.js";
import { verifyHmacSignature } from "../signature.js";
import { toWhatsAppText } from "../format/markdown.js"; import { noAnswer } from "../send-retry.js";
import type { GatewayWebhookResult, HeaderAccessor } from "../webhook-registry.js";
import type { MessageEvent, PlatformAdapter, SendResult } from "../types.js";

/** Platform id of the WhatsApp adapter. */
export const WHATSAPP_PLATFORM = "whatsapp";
/** The header Meta sends the body signature in. */
export const WHATSAPP_SIGNATURE_HEADER = "x-hub-signature-256";
const WHATSAPP_MAX_MESSAGE_LENGTH = 4096;
/** The webhook fields to subscribe in the Meta app: the `messages` change is the only one decoded. */
export const WHATSAPP_WEBHOOK_FIELDS: readonly string[] = ["messages"];
/** The default Graph API version of the Cloud API URL (`v25.0`, supported by Meta until July 29, 2028 — >= 12 months past December 2026 launch). Pass `graphApiVersion` to target another supported version. */
export const WHATSAPP_GRAPH_API_VERSION = "v25.0";
/** Verify Meta's `X-Hub-Signature-256` (HMAC-SHA256 over the raw body) — same primitive as GitHub. */
export function verifyWhatsAppSignature(secret: string, rawBody: string | Uint8Array, header: HeaderAccessor): boolean {
  return verifyHmacSignature(secret, rawBody, header(WHATSAPP_SIGNATURE_HEADER));
}

/**
 * Build the GET verification handshake handler for a given `verifyToken` (the app-configured value). Meta
 * sends `hub.mode=subscribe`, `hub.verify_token`, `hub.challenge`; on a token match we echo the challenge as
 * plain text (status 200), else undefined (→ the registry 403s).
 */
export function whatsAppChallenge(verifyToken: string): (query: HeaderAccessor) => GatewayWebhookResult | undefined {
  return (query) => {
    if (query("hub.mode") === "subscribe" && verifyToken.length > 0 && query("hub.verify_token") === verifyToken) {
      const challenge = query("hub.challenge");
      if (challenge !== undefined) {
        return { status: 200, text: challenge };
      }
    }
    return undefined;
  };
}

interface WhatsAppPayload {
  readonly entry?: ReadonlyArray<{
    readonly changes?: ReadonlyArray<{
      readonly value?: {
        readonly contacts?: ReadonlyArray<{ readonly wa_id?: string; readonly profile?: { readonly name?: string } }>;
        readonly messages?: ReadonlyArray<{
          readonly from?: string;
          readonly id?: string;
          readonly type?: string;
          readonly text?: { readonly body?: string };
        }>;
      };
    }>;
  }>;
}

/**
 * Decode a WhatsApp Cloud webhook body into one {@link MessageEvent} per text message, in order, across
 * every entry and change: Meta batches several messages into one delivery. Status/read receipts and
 * non-text messages (images, audio, …) are skipped. WhatsApp is always a 1:1 DM keyed by the sender's
 * `wa_id`. Register this as the platform's `decode`, so each message runs its own turn.
 */
export function decodeWhatsAppMessages(rawBody: string): MessageEvent[] {
  const payload = JSON.parse(rawBody) as WhatsAppPayload;
  const events: MessageEvent[] = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      for (const message of value?.messages ?? []) {
        const text = message.text?.body;
        if (message.type !== "text" || typeof message.from !== "string" || typeof text !== "string" || text.length === 0) {
          continue;
        }
        const name = value?.contacts?.find((c) => c.wa_id === message.from)?.profile?.name;
        events.push({
          source: {
            platform: WHATSAPP_PLATFORM,
            chatId: message.from,
            userId: message.from,
            chatType: "dm",
            ...(name !== undefined ? { userName: name } : {})
          },
          text,
          ...(message.id !== undefined ? { messageId: message.id } : {})
        });
      }
    }
  }
  return events;
}

/**
 * The FIRST text message of a WhatsApp Cloud webhook body, or undefined when it has none (a status
 * callback, or only non-text messages). Kept for callers that handle one message per delivery; register
 * {@link decodeWhatsAppMessages} instead, or the rest of a batch is dropped.
 */
export function decodeWhatsAppMessage(rawBody: string): MessageEvent | undefined {
  return decodeWhatsAppMessages(rawBody)[0];
}

export interface WhatsAppAdapterOptions {
  /** The Cloud API access token (outbound bearer). */
  readonly accessToken: string;
  /** The business phone-number id the send is issued from. */
  readonly phoneNumberId: string;
  /** `fetch` for the Cloud API. Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /**
   * How the agent's Markdown is sent. `"markdown"` converts it to WhatsApp formatting through `formatMessage`; `"plain"`
   * sends text as it is. Defaults to `"markdown"`.
   */
  readonly format?: "markdown" | "plain";
}

/** One reply button of an interactive message: `id` comes back in `interactive.button_reply.id` (at most 256 characters), `title` is shown (at most 20). */
export interface WhatsAppReplyButton {
  readonly id: string;
  readonly title: string;
}

/** The WhatsApp adapter: text sends, plus interactive reply-button messages. */
export interface WhatsAppAdapter extends PlatformAdapter {
  /** Sends an interactive `button` message: a body of at most 1024 characters and one to three reply buttons. */
  sendButtons(chatId: string, body: string, buttons: readonly WhatsAppReplyButton[]): Promise<SendResult>;
  /**
   * Mark an inbound message read and ask WhatsApp to show the typing indicator, which it clears when the reply arrives or
   * after about 25 seconds. Resolves false on any failure, or after 5 seconds without an answer; never throws.
   */
  markReadWithTyping(messageId: string): Promise<boolean>;
}

const characters = (value: string) => [...value].length;

/** Meta's limits, counted in characters: body 1 to 1024, one to three buttons, each id 1 to 256 and each title 1 to 20 (not blank), ids and titles unique. */
function validReplyButtons(body: unknown, buttons: readonly unknown[]): boolean {
  if (typeof body !== "string" || characters(body) < 1 || characters(body) > 1024 || !Array.isArray(buttons) || buttons.length < 1 || buttons.length > 3) return false;
  const ids = new Set<string>(), titles = new Set<string>();
  for (const button of buttons) {
    const id = typeof button === "object" && button !== null ? (button as { id?: unknown }).id : undefined;
    const title = typeof button === "object" && button !== null ? (button as { title?: unknown }).title : undefined;
    if (typeof id !== "string" || typeof title !== "string" || characters(id) < 1 || characters(id) > 256 ||
      title.trim() === "" || characters(title) > 20 || ids.has(id) || titles.has(title)) return false;
    ids.add(id); titles.add(title);
  }
  return true;
}

/** The image types and size (5 MB) the Cloud API sends as an image message; other files go as a document. */
const WHATSAPP_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png"]);
const WHATSAPP_IMAGE_MAX_BYTES = 5 * 1000 * 1000;

/** Meta error codes for a rate limit (calls, pair or business-account throttling). */
const META_THROTTLE_CODES: ReadonlySet<number> = new Set([4, 17, 32, 613, 80007, 130429, 131056]);
/** Meta's "parameter value is not valid" code, which a quote of an unknown or expired message gets. */
const META_INVALID_PARAMETER = 131009;
// A WhatsApp message id (`wamid.` and base64 characters). Exec is captured at load, so a later RegExp.prototype patch cannot change the decision.
const wamidExec = RegExp.prototype.exec.bind(/^wamid\.[A-Za-z0-9_=+/-]{1,256}$/);
const quotable = (replyTo: unknown): replyTo is string => typeof replyTo === "string" && wamidExec(replyTo) !== null;

/** The outbound WhatsApp transport (Cloud API `/{phone_number_id}/messages`). */
export function createWhatsAppAdapter(options: WhatsAppAdapterOptions): WhatsAppAdapter {
  const doFetch = options.fetch ?? fetch;
  const url = whatsAppMessagesUrl(options), mediaUrl = `${url.slice(0, url.lastIndexOf("/"))}/media`;
  return {
    platform: WHATSAPP_PLATFORM,
    maxMessageLength: WHATSAPP_MAX_MESSAGE_LENGTH,
    captionMaxLength: 1024,
    ...(options.format !== "plain" ? { formatMessage: toWhatsAppText } : {}),
    async markReadWithTyping(messageId): Promise<boolean> {
      try {
        const res = await doFetch(url, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
          headers: { "content-type": "application/json", authorization: `Bearer ${options.accessToken}` },
          body: JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: messageId, typing_indicator: { type: "text" } })
        });
        const json = (await res.json()) as { success?: boolean; error?: unknown };
        return res.ok && json.error === undefined && json.success === true;
      } catch { return false; }
    },
    // A reply quotes the message it answers (`context.message_id`) when replyTo is a WhatsApp message id.
    async send(chatId, content, replyTo): Promise<SendResult> {
      const text = { type: "text", text: { body: content } };
      if (!quotable(replyTo)) return (await post(text, chatId)).result;
      const quoted = await post({ ...text, context: { message_id: replyTo } }, chatId);
      // A refused quote must not lose the reply: that chunk goes once more without it, then the usual failure path.
      return quoted.refusedQuote ? (await post(text, chatId)).result : quoted.result;
    },
    /**
     * Upload the file with `POST /{phone-number-id}/media` (multipart: `messaging_product`, `type`, `file`), then send it by
     * the returned media id: a JPEG or PNG of at most 5 MB as an `image` message, anything else as a `document` with its file name.
     * A `caption` (at most 1024 characters) goes with it, and a quotable `replyTo` quotes that message, as `send` does; a refused
     * quote sends the file once more without it. An upload that is refused for good carries the refusal its error message or
     * `error_data.details` names ({@link uploadRefusal}): `"type"`, `"size"`, or `"upload"` when they do not say why.
     */
    async sendFile(chatId, file, replyTo, sendOptions): Promise<SendResult> {
      try {
        const form = new FormData();
        form.set("messaging_product", "whatsapp");
        form.set("type", file.mimeType);
        form.set("file", new Blob([new Uint8Array(file.data)], { type: file.mimeType }), file.filename);
        const res = await doFetch(mediaUrl, { method: "POST", headers: { authorization: `Bearer ${options.accessToken}` }, body: form });
        const json = (await res.json()) as { id?: unknown; error?: { message?: string; code?: number; is_transient?: boolean; error_data?: unknown } };
        if (json.error !== undefined || typeof json.id !== "string" || json.id === "") {
          const wait = retryAfterMs(res.headers);
          const throttled = json.error?.is_transient === true || (json.error?.code !== undefined && META_THROTTLE_CODES.has(json.error.code));
          const retryable = transientStatus(res.status) || throttled;
          return { success: false, error: json.error?.message ?? "WhatsApp media upload failed",
            retryable, ...(retryable ? {} : { refusal: uploadRefusal(json.error) }), ...(wait !== undefined ? { retryAfterMs: wait } : {}) };
        }
        const image = WHATSAPP_IMAGE_TYPES.has(file.mimeType) && file.data.byteLength <= WHATSAPP_IMAGE_MAX_BYTES;
        const caption = sendOptions?.caption !== undefined && sendOptions.caption !== "" ? { caption: sendOptions.caption } : {};
        const message = image ? { type: "image", image: { id: json.id, ...caption } } : { type: "document", document: { id: json.id, filename: file.filename, ...caption } };
        if (!quotable(replyTo)) return (await post(message, chatId)).result;
        const quoted = await post({ ...message, context: { message_id: replyTo } }, chatId);
        return quoted.refusedQuote ? (await post(message, chatId)).result : quoted.result;
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error), retryable: true };
      }
    },
    sendButtons: async (chatId, body, buttons) => {
      if (!validReplyButtons(body, buttons)) return { success: false, error: "Invalid WhatsApp reply-button message", retryable: false };
      return (await post({ type: "interactive", interactive: { type: "button", body: { text: body },
        action: { buttons: buttons.map((button) => ({ type: "reply", reply: { id: button.id, title: button.title } })) } } }, chatId)).result;
    }
  };
  /** `refusedQuote`: a final refusal (not retryable) with HTTP 400 or Meta code 131009, which an invalid quote gets. */
  async function post(message: Record<string, unknown>, chatId: string): Promise<{ readonly result: SendResult; readonly refusedQuote: boolean }> { let answered = false;
    try {
      const res = await doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${options.accessToken}` },
        body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: chatId, ...message })
      });
      const json = (await res.json()) as { messages?: ReadonlyArray<{ id?: string }>; error?: { message?: string; code?: number; is_transient?: boolean } }; answered = true;
      const id = json.messages?.[0]?.id;
      if (json.error === undefined) {
        return { result: { success: true, ...(id !== undefined ? { messageId: id } : {}) }, refusedQuote: false };
      }
      const wait = retryAfterMs(res.headers);
      const throttled = json.error.is_transient === true || (json.error.code !== undefined && META_THROTTLE_CODES.has(json.error.code));
      const retryable = transientStatus(res.status) || throttled;
      return { result: { success: false, ...(json.error.message !== undefined ? { error: json.error.message } : {}),
        retryable, ...(wait !== undefined ? { retryAfterMs: wait } : {}) },
        refusedQuote: !retryable && (res.status === 400 || json.error.code === META_INVALID_PARAMETER) };
    } catch (error) {
      return { result: { success: false, error: error instanceof Error ? error.message : String(error), ...(answered ? { retryable: true } : noAnswer(error)) }, refusedQuote: false };
    }
  }
}

const WHATSAPP_TYPE_LIST_REFUSAL = /param file must be a file with one of the following types/i;
const WHATSAPP_TYPE_WORD = /\b(type|format|mime)\b/i;
const WHATSAPP_NOT_ACCEPTED = /unsupported|invalid/i;
const WHATSAPP_TOO_LARGE = /too (large|big)|size|exceed/i;

/**
 * The refusal a media upload that failed for good carries, read from the Graph error `message` and `error_data.details`:
 * `"type"` when they say the file type is not taken (code 100 `Param file must be a file with one of the following types`, or
 * a type, format or MIME word with unsupported or invalid), `"size"` when they say it is too large, else `"upload"`
 * (a bare `(#131053) Media upload error` does not say why).
 */
function uploadRefusal(error: { readonly message?: string; readonly error_data?: unknown } | undefined): "type" | "size" | "upload" {
  const data = error?.error_data;
  const details = typeof data === "object" && data !== null && typeof (data as { details?: unknown }).details === "string"
    ? (data as { details: string }).details : "";
  const said = [error?.message ?? "", details];
  if (said.some(text => WHATSAPP_TYPE_LIST_REFUSAL.test(text) || (WHATSAPP_TYPE_WORD.test(text) && WHATSAPP_NOT_ACCEPTED.test(text)))) return "type";
  if (said.some(text => WHATSAPP_TOO_LARGE.test(text))) return "size";
  return "upload";
}

export interface WhatsAppAdapterOptions {
  /**
   * The Graph API version in the URL, such as `"v25.0"`. Defaults to {@link WHATSAPP_GRAPH_API_VERSION}
   * (supported by Meta until 29 July 2028). Throws when it is not `v<major>.<minor>`.
   */
  readonly graphApiVersion?: string;
}

/** The Cloud API `/messages` URL for the adapter's phone number and Graph API version. */
function whatsAppMessagesUrl(options: WhatsAppAdapterOptions): string {
  const version = options.graphApiVersion ?? WHATSAPP_GRAPH_API_VERSION;
  if (!/^v\d+\.\d+$/.test(version)) {
    throw new Error(`graphApiVersion must look like "v25.0"; got ${JSON.stringify(version)}.`);
  }
  return `https://graph.facebook.com/${version}/${options.phoneNumberId}/messages`;
}
