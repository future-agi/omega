/**
 * Echo adapter — the reference/starter platform whose transport IS the HTTP request/response, so the entire
 * inbound → authorize → session → brain → outbound seam is provable end-to-end with NO platform SDK. A
 * client POSTs a signed JSON body `{ chatId, userId?, text }`; the reply rides the webhook response (no
 * outbound adapter). This is what the first packet proves against the real agent-run brain; every real
 * platform (Telegram, Slack, …) is the same registration with a real decode + outbound adapter.
 */
import type { MessageEvent } from "../types.js";

/**
 * Platform id of the echo adapter.
 *
 * @remarks Security: the pairing gate treats this platform like any other unless `allowPlatforms` lists it. Its
 * webhook entry requires a signed timestamp (300 s window) unless it sets `replayWindowSec: 0`.
 */
export const ECHO_PLATFORM = "echo";

/** The JSON body shape the echo webhook accepts. */
interface EchoPayload {
  readonly chatId?: unknown;
  readonly userId?: unknown;
  readonly text?: unknown;
  readonly messageId?: unknown;
  readonly chatType?: unknown;
  readonly threadId?: unknown;
}

/**
 * Decode a raw echo webhook body into a {@link MessageEvent}. Throws on malformed JSON or a missing
 * `chatId`/`text` (→ the registry maps that to 400). `userId` defaults to `chatId` (a DM is one user);
 * `messageId` (when present) drives dedupe.
 */
export function decodeEchoBody(rawBody: string): MessageEvent {
  const payload = JSON.parse(rawBody) as EchoPayload;
  const chatId = typeof payload.chatId === "string" ? payload.chatId : "";
  const text = typeof payload.text === "string" ? payload.text : "";
  if (chatId.length === 0 || text.length === 0) {
    throw new Error("echo body requires non-empty string fields chatId and text");
  }
  const userId = typeof payload.userId === "string" && payload.userId.length > 0 ? payload.userId : chatId;
  const chatType = payload.chatType === "group" || payload.chatType === "channel" ? payload.chatType : "dm";
  return {
    source: {
      platform: ECHO_PLATFORM,
      chatId,
      userId,
      chatType,
      ...(typeof payload.threadId === "string" ? { threadId: payload.threadId } : {})
    },
    text,
    ...(typeof payload.messageId === "string" ? { messageId: payload.messageId } : {})
  };
}
