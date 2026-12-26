import { ownField } from "./own-fields.js";
import type { Message } from "./types.js";

/**
 * Set by a host on the system message of a saved turn that waits for an approval: write it as it would be written now.
 * It never reaches a model or a new transcript, because the message that carries it is the one that is replaced.
 */
const SYSTEM_TEXT_OF_NOW_METADATA_KEY = "omegaSystemTextOfNow";

export function withSystemTextOfNow(message: Message): Message {
  return { ...message, metadata: { ...message.metadata, [SYSTEM_TEXT_OF_NOW_METADATA_KEY]: true } };
}

/** The messages that a turn goes on with after its approval: the saved ones, with the system text of now when the host asks for it. */
export function resumedTurnMessages(saved: readonly Message[], now: readonly Message[]): Message[] {
  const [own, ...rest] = saved;
  const fresh = now[0];
  return own?.role === "system" &&
    fresh?.role === "system" &&
    ownField(ownField(own, "metadata") ?? {}, SYSTEM_TEXT_OF_NOW_METADATA_KEY) === true
    ? [fresh, ...rest]
    : [...saved];
}
