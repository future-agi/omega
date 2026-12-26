import { ownField } from "../../../own-fields.js";
import { withSystemTextOfNow } from "../../../resumed-system-text.js";
import type { Message } from "../../../types.js";

/**
 * The memories of a managed run stand in its system text, and that text is the first message of the saved transcript. A
 * run that goes on, after an approval or in a new process, reads its memories again. It has to be given the ones of
 * today, once, and none that was changed or forgotten in the meantime. So its system text is written anew every time,
 * and the saved one only serves when the memory store does not answer.
 */
export const MANAGED_RECALL_PROMPT_MARKER = "## Recalled managed-task lessons";

/** Where the memories stand in a saved system text, as `[start, length]`. What follows them in it is not theirs. */
const RECALL_SPAN_METADATA_KEY = "managedRecallSpan";

const carriesRecall = ({ role, content }: Message): boolean =>
  role === "system" &&
  typeof content === "string" &&
  content.includes(MANAGED_RECALL_PROMPT_MARKER);

/** The transcript as it is saved: its system text says where the memories stand. */
export function withRecallSpan(
  messages: readonly Message[],
  recalledLessons: string | undefined,
): readonly Message[] {
  const own = messages[0];
  if (recalledLessons === undefined || own?.role !== "system" || typeof own.content !== "string")
    return messages;
  const start = own.content.indexOf(recalledLessons);
  if (start < 0) return messages;
  return [
    {
      ...own,
      metadata: { ...own.metadata, [RECALL_SPAN_METADATA_KEY]: [start, recalledLessons.length] },
    },
    ...messages.slice(1),
  ];
}

/** The memories that a saved transcript was written with. Earlier versions did not say where they end: then all that follows counts. */
export function savedRecalledLessons(messages: readonly Message[] | undefined): string | undefined {
  const own = messages?.find(carriesRecall);
  if (typeof own?.content !== "string") return undefined;
  const span = ownField(ownField(own, "metadata") ?? {}, RECALL_SPAN_METADATA_KEY);
  const [start, length] = Array.isArray(span) ? (span as readonly unknown[]) : [];
  return typeof start === "number" &&
    typeof length === "number" &&
    own.content.startsWith(MANAGED_RECALL_PROMPT_MARKER, start)
    ? own.content.slice(start, start + length)
    : own.content.slice(own.content.indexOf(MANAGED_RECALL_PROMPT_MARKER));
}

/**
 * A saved transcript without the system text of its run, for a run whose runtime puts a new one in front. Earlier
 * versions left the old text behind the new one, so every one that has memories goes.
 */
export function withoutOwnSystemText(messages: readonly Message[]): readonly Message[] {
  return messages.filter((message, index) =>
    index === 0 ? message.role !== "system" : !carriesRecall(message),
  );
}

/** The same for a turn that waits for an approval. It goes on as it was saved, so its first message asks for the new text. */
export function withOwnSystemTextOfNow(messages: readonly Message[]): readonly Message[] {
  const own = messages[0];
  return own?.role === "system"
    ? [withSystemTextOfNow(own), ...withoutOwnSystemText(messages)]
    : withoutOwnSystemText(messages);
}
