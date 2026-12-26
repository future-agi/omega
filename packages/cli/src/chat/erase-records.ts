/** Takes records, and what had been recalled for a message, out of a chat's memory file, in whichever chat they were written. */
import {
  type MemoryDeletionReceipt,
  type MemoryRecord,
  type MemoryStore,
  verifiablyDeleteMemories,
  verifiablyDeleteMemory,
} from "@omega/core";
import { playbooksFirst, playbooksMadeOf } from "../playbooks-of-users.js";
import type { SocietyBrain } from "../society/brain.js";
import { hasRecalledBlock, ownWords } from "./recalled-facts.js";

export interface NotErased {
  readonly record: MemoryRecord;
  readonly reason: string;
}

export interface ErasedRecords {
  /** What is gone, each playbook before the task it was made of. */
  readonly gone: readonly {
    readonly record: MemoryRecord;
    readonly proofSha256: string;
    /** Looked up again and found absent. */
    readonly verified: boolean;
    /** None when the store stopped with an error at one of the records that went together. */
    readonly receipt?: MemoryDeletionReceipt;
  }[];
  /** What is still stored, and why. */
  readonly failed: readonly NotErased[];
  /** What is still stored because `until` had come. */
  readonly notYet: readonly MemoryRecord[];
}

const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Erases `records` in their order, and with each the playbooks without a user that were made of it (playbooks-of-users.ts).
 * `whole` is the whole memory file (`unfilteredChatMemory`), not what one chat may read, and `stored` what is in it. Records with
 * the same text go together: one alone cannot be confirmed as absent while another one has its text. What cannot be erased is in
 * `failed`; the others go on. Each takes one write of the file and more, about a tenth of a second, so a caller with many of them
 * can say until when (`Date.now()`) it wants to wait.
 */
export async function eraseRecords(
  whole: MemoryStore,
  records: readonly MemoryRecord[],
  reason: string,
  stored: readonly MemoryRecord[],
  until = Number.POSITIVE_INFINITY,
): Promise<ErasedRecords> {
  const gone: ErasedRecords["gone"][number][] = [];
  const failed: NotErased[] = [];
  const isIn = (
    done: readonly { readonly record: MemoryRecord }[],
    { id }: MemoryRecord,
  ): boolean => done.some(({ record }) => record.id === id);
  const isDone = (record: MemoryRecord): boolean => isIn(gone, record) || isIn(failed, record);
  const list = playbooksFirst(records);
  for (const first of list) {
    if (isDone(first)) continue;
    if (Date.now() >= until) break;
    const ready: MemoryRecord[] = [];
    for (const record of list.filter((one) => one.content === first.content && !isDone(one))) {
      try {
        // First: a task hides the playbook that is made of it from the chats that may not read the task.
        for (const made of playbooksMadeOf(stored, [record])) {
          if (isIn(gone, made)) continue;
          const receipt = await verifiablyDeleteMemory(whole, made.id, { reason });
          if (receipt.deleted) {
            gone.push({
              record: made,
              proofSha256: receipt.contentSha256 ?? "",
              verified: receipt.verified,
              receipt,
            });
          } else if ((await whole.list()).some(({ id }) => id === made.id)) {
            throw new Error("a playbook made of it could not be erased, so both are still stored");
          }
        }
        ready.push(record);
      } catch (error) {
        failed.push({ record, reason: why(error) });
      }
    }
    try {
      const receipts = await verifiablyDeleteMemories(
        whole,
        ready.map(({ id }) => id),
        { reason },
      );
      for (const [index, receipt] of receipts.entries()) {
        const record = ready[index]!;
        if (receipt.deleted)
          gone.push({
            record,
            proofSha256: receipt.contentSha256 ?? "",
            verified: receipt.verified,
            receipt,
          });
        else failed.push({ record, reason: "the store did not delete the record" });
      }
    } catch (error) {
      // It stopped at one of them: the store says which are gone. Without an answer none is called gone.
      const left = await whole.list().then(
        (all) => new Set(all.map(({ id }) => id)),
        () => undefined,
      );
      for (const record of ready) {
        if (left?.has(record.id) === false) gone.push({ record, proofSha256: "", verified: false });
        else failed.push({ record, reason: why(error) });
      }
    }
  }
  return { gone, failed, notYet: list.filter((record) => !isDone(record)) };
}

/**
 * Erases `facts`, however long it takes, and then, until `until`, the records that have a fact in words of their own (`said`).
 * Those with the very text of a fact go with it.
 */
export async function eraseFacts(
  whole: MemoryStore,
  facts: readonly MemoryRecord[],
  said: readonly MemoryRecord[],
  reason: string,
  stored: readonly MemoryRecord[],
  until: number,
): Promise<ErasedRecords> {
  const isTwin = (record: MemoryRecord): boolean =>
    facts.some(({ content }) => content === record.content);
  const first = await eraseRecords(whole, [...facts, ...said.filter(isTwin)], reason, stored);
  const then = await eraseRecords(
    whole,
    said.filter((record) => !isTwin(record)),
    reason,
    stored,
    until,
  );
  return {
    gone: [...first.gone, ...then.gone],
    failed: [...first.failed, ...then.failed],
    notYet: then.notYet,
  };
}

/**
 * Takes `facts` out of what Omega keeps for its teams (society/brain-store.ts): the model's `remember` tool puts a copy of a fact
 * there. Answers the line a person has to read when that was not possible: with the fact gone, no later /forget would find it.
 */
export async function forgetForTeams(
  brain: Pick<SocietyBrain, "dir" | "forgetFacts"> | undefined,
  facts: readonly string[],
): Promise<string | undefined> {
  if (brain?.forgetFacts === undefined || facts.length === 0) return undefined;
  try {
    await brain.forgetFacts(facts);
    return undefined;
  } catch (error) {
    return `A team can still be given it: what Omega keeps for teams, in ${brain.dir}, could not be changed (${why(error)}). To try again, save it once more with /remember, then run the same /forget.`;
  }
}

export interface CleanedMessages {
  /** The messages whose own words are all that memory still has of them. */
  readonly cleaned: readonly MemoryRecord[];
  /** Looked up again: neither these messages nor the log of the file have a block any more. */
  readonly verified: boolean;
  readonly failed: readonly NotErased[];
  readonly notYet: readonly MemoryRecord[];
}

/** What a store that keeps its records in a file offers beside `MemoryStore`. */
interface Rewritable {
  update?(id: string, patch: { readonly content: string }): Promise<MemoryRecord | undefined>;
  /** Takes the text of a record out of the log of what was written. */
  redactMemoryOperations?(id: string, options: { readonly includeLinks: boolean }): Promise<number>;
  listOperations?(): Promise<
    readonly { readonly memoryId?: string; readonly before?: unknown; readonly after?: unknown }[]
  >;
}

/**
 * Takes what had been recalled for `messages` (recalled-facts.ts) out of what memory kept of them; the person's own words stay. A
 * message with no words of its own is erased, and so is one that the store cannot write anew.
 */
export async function takeOutOfMessages(
  whole: MemoryStore,
  messages: readonly MemoryRecord[],
  reason: string,
  until = Number.POSITIVE_INFINITY,
): Promise<CleanedMessages> {
  const store = whole as MemoryStore & Rewritable;
  const cleaned: MemoryRecord[] = [];
  const failed: NotErased[] = [];
  const notYet: MemoryRecord[] = [];
  let verified = true;
  const written = async (record: MemoryRecord): Promise<boolean> => {
    const content = ownWords(record.content);
    if (
      content.trim() === "" ||
      store.update === undefined ||
      store.redactMemoryOperations === undefined
    )
      return false;
    try {
      if ((await store.update(record.id, { content })) === undefined) return false;
      await store.redactMemoryOperations(record.id, { includeLinks: true });
      return true;
    } catch {
      return false;
    }
  };
  for (const record of messages) {
    if (Date.now() >= until) {
      notYet.push(record);
      continue;
    }
    if (await written(record)) {
      cleaned.push(record);
      continue;
    }
    const erased = await eraseRecords(whole, [record], reason, []);
    failed.push(...erased.failed);
    if (erased.gone.length > 0) cleaned.push(record);
    verified &&= erased.gone.every((one) => one.verified);
  }
  if (cleaned.length > 0 && verified) {
    const ids = new Set(cleaned.map(({ id }) => id));
    try {
      const log = (await store.listOperations?.()) ?? [];
      verified =
        !(await whole.list()).some(({ id, content }) => ids.has(id) && hasRecalledBlock(content)) &&
        !log.some(
          ({ memoryId, before, after }) =>
            memoryId !== undefined &&
            ids.has(memoryId) &&
            hasRecalledBlock(JSON.stringify([before, after])),
        );
    } catch {
      verified = false;
    }
  }
  return { cleaned, verified, failed, notYet };
}
