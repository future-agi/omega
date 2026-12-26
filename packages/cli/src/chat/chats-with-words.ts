/**
 * `/forget <words>` takes out what the person asked Omega to remember. The same words can also stand in chats that nobody asked it to
 * remember, and other chats can be given those: the person reads how many chats that are, and how to take them out.
 */
import type { MemoryStore } from "@omega/core";
import { ownField } from "../own-fields.js";
import { turnsStillGiven } from "./forgotten-turns.js";
import { savedOnPurpose } from "./memory-operator.js";
import { asThePerson } from "./places-of-words.js";
import { chatOf } from "./words-of-chats.js";

/** How many chats have all words of `query` in what memory and the past turns keep of them. */
export async function chatsWithWords(memory: MemoryStore, query: string): Promise<number> {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return 0;
  const hasThem = (text: string): boolean => {
    const plain = text.toLowerCase();
    return words.every((word) => plain.includes(word));
  };
  const chats = new Set<string | undefined>();
  for (const record of await asThePerson(() => memory.list()))
    if (!savedOnPurpose(record) && hasThem(record.content)) chats.add(chatOf(record));
  turnsStillGiven(memory, (turn) => {
    const names = hasThem(turn.goal);
    if (names) chats.add(ownField(turn, "sessionId"));
    return names;
  });
  chats.delete(undefined);
  return chats.size;
}

export const chatsWithWordsLines = (count: number, query: string): readonly string[] =>
  count === 0
    ? []
    : [
        `${count} chat${count === 1 ? " has" : "s have"} these words in ${count === 1 ? "its" : "their"} messages, and other chats can be given them. /history --all ${query} shows where.`,
        "To take them out, open such a chat with /resume and type /delete confirm: all of its messages go, also from memory.",
      ];
