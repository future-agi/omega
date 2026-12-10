/**
 * Session-key derivation — maps an inbound {@link MessageSource} to the stable conversation id the brain
 * uses. Ported from Hermes `gateway/session.py` (SessionSource → session_key) with its critical isolation
 * rule: a DM is one private conversation per chat, but in a GROUP/CHANNEL each USER gets their own session
 * so two people's contexts (and the agent's memory of them) never leak across each other. A thread/topic,
 * when present, further subdivides. Pure + deterministic.
 */
import type { MessageSource } from "./types.js";

/**
 * A colon-joined path segment made safe: `%` and `:` are percent-encoded, so no segment holds a separator and
 * two different ids can never encode to the same text (`a:b` and `a_b` stay two sessions).
 */
export function seg(value: string): string {
  return value.replace(/%/g, "%25").replace(/:/g, "%3A");
}

/**
 * Build the conversation session key for a source:
 *  - DM:            `platform:dm:<chatId>[:t:<threadId>]`         (one private conversation per chat)
 *  - group/channel: `platform:<chatType>:<chatId>:u:<userId>[:t:<threadId>]`  (per-USER in the shared room)
 *
 * @param source - The message source.
 * @returns The session key.
 */
export function buildSessionKey(source: MessageSource): string {
  const parts = [seg(source.platform), source.chatType, seg(source.chatId)];
  if (source.chatType !== "dm") {
    parts.push("u", seg(source.userId));
  }
  if (source.threadId !== undefined && source.threadId.length > 0) {
    parts.push("t", seg(source.threadId));
  }
  return parts.join(":");
}
