/**
 * Where a row of the chat went when `/compact` folded it: into the summary row that stands for it. A turn that was
 * folded is still in the chat; one that `/rewind` took away is not.
 */
import type { Message } from "@omega/core";

const foldedInto = new WeakMap<Message, Message>();

/** `summary` stands for the rows of `before` that are not in `after` any more. */
export function noteFoldedRows(
  before: readonly Message[],
  summary: Message,
  after: readonly Message[],
): void {
  const kept = new Set(after);
  for (const row of before) if (!kept.has(row)) foldedInto.set(row, summary);
}

/** Whether the chat still has this row, as itself or in a summary. */
export function isRowInChat(history: readonly Message[], row: Message): boolean {
  const summary = foldedInto.get(row);
  return history.includes(row) || (summary !== undefined && isRowInChat(history, summary));
}
