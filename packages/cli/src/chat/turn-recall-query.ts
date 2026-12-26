/**
 * What the chat searches its facts with: the message, or, for one that names nothing a memory could have ("Go on.", "Yes,
 * please."), that message together with the last one of the person that says more. The rules are those a run of `@omega/core`
 * searches its memory with (packages/core/src/turn-recall-query.ts, no public export); turn-recall-query.test.ts holds the two
 * together.
 */
import type { MemorySearchResult, Message } from "@omega/core";
import { playbooksIn } from "./said-in.js";
import { isRuntimeGeneratedUserMessage, syntheticTurnTag } from "./transcript-turns.js";

const FEW_WORDS = 3;
const FEW_LETTERS = 20;

const wordsIn = (text: string): readonly string[] =>
  text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

function saysLittle(text: string): boolean {
  const words = wordsIn(text);
  return words.length <= FEW_WORDS && [...words.join("")].length < FEW_LETTERS;
}

const wordsOf = ({ content }: Message): string =>
  (typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  ).trim();

/** A turn with the person's own words: no note of the runtime, no row that a command or another agent wrote. */
const isPersons = (turn: Message): boolean =>
  turn.role === "user" &&
  turn.metadata?.runtimeContinuation === undefined &&
  syntheticTurnTag(turn) === undefined &&
  !isRuntimeGeneratedUserMessage(turn);

export function turnRecallQuery(asked: string, history: readonly Message[]): string {
  if (!saysLittle(asked)) return asked;
  const before = history.filter((turn) => isPersons(turn) && !saysLittle(wordsOf(turn))).at(-1);
  return before === undefined ? asked : `${wordsOf(before)}\n${asked}`;
}

const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const tellingWords = (asked: string): readonly string[] =>
  wordsIn(asked).filter((word) => [...word].length >= (UNSPACED.test(word) ? 2 : 3));

/** The short message by itself, when it has a word that a fact can have too ("Landlord name?"). */
export function ownRecallText(asked: string, history: readonly Message[]): string | undefined {
  return turnRecallQuery(asked, history) !== asked && tellingWords(asked).length > 0
    ? asked
    : undefined;
}

/** What the wider search found, with the hits that have a word of the short message before it, in half of the `places` at most. */
export function ownHitsFirst<
  Hit extends { readonly record: { readonly id: string; readonly content: string } },
>(asked: string, own: readonly Hit[], wide: readonly Hit[], places: number): Hit[] {
  const telling = tellingWords(asked);
  const named = own.filter(({ record }) => {
    const content = record.content.toLowerCase();
    const words = new Set(wordsIn(content));
    return telling.some((word) => (UNSPACED.test(word) ? content.includes(word) : words.has(word)));
  });
  const hits = new Map<string, Hit>();
  for (const hit of [...named.slice(0, Math.ceil(places / 2)), ...wide, ...named]) {
    if (!hits.has(hit.record.id)) hits.set(hit.record.id, hit);
  }
  return [...hits.values()];
}

/** How many facts stand before a message. */
export const FACTS_BEFORE_A_MESSAGE = 5;

/**
 * The search for the facts of a message, without the playbooks that were made only of messages which stand in the chat. `isFact`
 * tells the facts from the rest of what the store finds.
 */
export async function searchFactsOfTurn(
  find: (text: string) => Promise<MemorySearchResult[]>,
  asked: string,
  history: readonly Message[],
  isFact: (hit: MemorySearchResult) => boolean,
): Promise<MemorySearchResult[]> {
  const isSaid = playbooksIn(history);
  const search = async (text: string): Promise<MemorySearchResult[]> =>
    (await find(text)).filter((hit) => !isSaid(hit));
  const own = ownRecallText(asked, history);
  const wide = search(turnRecallQuery(asked, history));
  if (own === undefined) return wide;
  // The message's own search is an extra one: without it the turn still has what the wider one finds.
  const found = await search(own).catch(() => []);
  return ownHitsFirst(own, found.filter(isFact), await wide, FACTS_BEFORE_A_MESSAGE);
}
