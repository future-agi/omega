/**
 * What a chat recalls for a message is no part of what memory keeps of that message (recalled-facts.ts). This view keeps it out
 * both ways: a message is written without it, and one that an earlier version wrote with it is read without it. So a fact
 * reaches the model from the memory that holds it, and from nowhere else once that one is erased.
 */
import type { MemoryRecord, MemorySearchResult, MemoryStore } from "@omega/core";
import { isFixedMember } from "./fixed-member.js";
import { ownWords } from "./recalled-facts.js";

/** The bounded lookup a store may offer beside `list()` (chat-user-memory.ts reads through it too). */
const FIND_LIVE = Symbol.for("omega.memory.findLive");

/** `record` with the person's own words; `record` itself when nothing had been recalled for it. */
function withOwnWords<R extends { readonly content: MemoryRecord["content"] }>(record: R): R {
  if (typeof record.content !== "string") return record;
  const words = ownWords(record.content);
  return words === record.content ? record : { ...record, content: words };
}

const hasWords = (record: MemoryRecord): boolean => record.content !== "";

/** The memory of a chat. Work on the whole file (`unfilteredChatMemory`), such as an erase, still sees what is stored. */
export function withOwnWordsOnly<S extends MemoryStore>(inner: S): S {
  const read = (records: readonly MemoryRecord[]): MemoryRecord[] =>
    records.map(withOwnWords).filter(hasWords);
  return new Proxy(inner, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || property === "constructor") return value;
      if (property === "put") {
        return (
          record: Parameters<MemoryStore["put"]>[0],
          ...rest: unknown[]
        ): Promise<MemoryRecord> =>
          value.call(target, withOwnWords(record), ...rest) as Promise<MemoryRecord>;
      }
      if (property === "search") {
        return async (...asked: unknown[]): Promise<MemorySearchResult[]> =>
          ((await value.apply(target, asked)) as MemorySearchResult[])
            .map((hit) => {
              const record = withOwnWords(hit.record);
              return record === hit.record ? hit : { ...hit, record };
            })
            .filter((hit) => hasWords(hit.record));
      }
      if (property === "list" || property === FIND_LIVE) {
        return async (...asked: unknown[]): Promise<MemoryRecord[]> =>
          read((await value.apply(target, asked)) as MemoryRecord[]);
      }
      return isFixedMember(target, property) ? value : (value.bind(target) as unknown);
    },
  });
}
