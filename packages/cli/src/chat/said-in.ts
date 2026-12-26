/**
 * What a past turn, or a playbook made of turns, says beside the messages that stand in the chat. One that says no more is not put
 * before the next message. A saved fact always is: it can say more than the messages it was made of.
 */
import { extractPlaybookFromRecord, type MemorySearchResult, type Message } from "@omega/core";
import { ownWords } from "./recalled-facts.js";
import type { ChatTrajectoryRecord } from "./trajectdb-bridge.js";

const plain = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** The words of a message; undefined when it has more than words, such as an image. */
function wordsOf({ content }: Message): string | undefined {
  if (typeof content === "string") return ownWords(content);
  const words = content.map((part) => (part.type === "text" ? part.text : undefined));
  return words.includes(undefined) ? undefined : ownWords(words.join("\n"));
}

/** A past turn has the beginning of a long message. */
const LONG = 140;

/** The past `turns` that say more than the messages in `history`: those of other chats, and what one changed, learned or failed in. */
export function turnsNotIn<
  T extends {
    readonly record: Pick<ChatTrajectoryRecord, "goal" | "status" | "filesChanged" | "lessons">;
  },
>(history: readonly Message[], turns: readonly T[]): T[] {
  if (turns.length === 0) return [];
  const said = history.flatMap((message) =>
    message.role === "user" ? [plain(wordsOf(message) ?? "")] : [],
  );
  return turns.filter(({ record: { goal, status, filesChanged, lessons } }) => {
    if (status === "failed" || filesChanged.length > 0 || lessons.length > 0) return true;
    const words = plain(goal);
    return !said.some((one) => one === words || (words.length >= LONG && one.startsWith(words)));
  });
}

const TASKED = "When tasked to: ";
const RESOLVED = "Apply verified resolution: ";

/** Whether a playbook says no more than the messages in `history`, which it was made of. */
function isPlaybookOf(record: MemorySearchResult["record"], said: readonly string[]): boolean {
  const playbook = extractPlaybookFromRecord(record);
  if (playbook === undefined || playbook.pitfallsToAvoid.length > 0) return false;
  const isSaid = (line: string, lead: string): boolean => {
    const words = line.startsWith(lead) ? plain(line.slice(lead.length)) : "";
    if (words === "") return false;
    return said.some((one) => one === words || (words.length >= LONG && one.startsWith(words)));
  };
  return (
    playbook.triggerConditions.every((line) => isSaid(line, TASKED)) &&
    playbook.steps.every((line) => /^Run \S+$/u.test(line) || isSaid(line, RESOLVED))
  );
}

/** Tells whether what memory found is a playbook that was made only of messages which stand in `history`. */
export function playbooksIn(history: readonly Message[]): (found: MemorySearchResult) => boolean {
  const said = history.map((message) => plain(wordsOf(message) ?? ""));
  return ({ record }) => isPlaybookOf(record, said);
}
