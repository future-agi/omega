/**
 * What a run searches its memory with: its message. One that names nothing a memory could have, such as "Go on.", "Yes, please."
 * or "继续", is asked together with the last message of the user before it that says more, so what counted for the task is still
 * there when the task goes on. A short message can also have a word of its own ("Landlord name?"): then it is searched by itself
 * too, and what has that word stands first. Only the search is widened; the model gets the message as it is.
 */
import {
  conversationTurnText,
  isConversationTurn,
  textAfterRecalledMemoryBlock,
} from "./conversation-request.js";
import { projectSemanticGoal } from "./semantic-goal.js";
import type { Message, RunInput } from "./types.js";

/** Up to three words and twenty letters or digits. Every script counts letters; not every one parts words with a space. */
const FEW_WORDS = 3;
const FEW_LETTERS = 20;

const wordsIn = (text: string): readonly string[] =>
  text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

function saysLittle(text: string): boolean {
  const words = wordsIn(text);
  return words.length <= FEW_WORDS && [...words.join("")].length < FEW_LETTERS;
}

/** The user's words of a turn, without what a run had recalled for it (`recallPlacement: "turn"`). */
function wordsOf(turn: Message): string {
  const text = conversationTurnText(turn.content);
  return (textAfterRecalledMemoryBlock(text) ?? text).trim();
}

/** The last turn of the user in `history` that says enough to search with. */
function lastWithWords(history: readonly Message[]): string | undefined {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const turn = history[index];
    if (turn === undefined || !isConversationTurn(turn)) continue;
    const words = wordsOf(turn);
    if (!saysLittle(words)) return words;
  }
  return undefined;
}

export function turnRecallQuery(input: Pick<RunInput, "input" | "history">): string {
  const asked = projectSemanticGoal(input.input);
  if (!saysLittle(asked)) return asked;
  const before = lastWithWords(input.history ?? []);
  return before === undefined ? asked : projectSemanticGoal(`${before}\n${asked}`);
}

/** Scripts that write their words without a space between them. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** The words of `asked` that tell one memory from another: "go", "on" and "ok" do not. */
const tellingWords = (asked: string): readonly string[] =>
  wordsIn(asked).filter((word) => [...word].length >= (UNSPACED.test(word) ? 2 : 3));

/** The short message by itself, when {@link turnRecallQuery} searches with more and it has a word that a memory can have too. */
export function ownRecallText(input: Pick<RunInput, "input" | "history">): string | undefined {
  const asked = projectSemanticGoal(input.input);
  return turnRecallQuery(input) !== asked && tellingWords(asked).length > 0 ? asked : undefined;
}

/**
 * `wide`, what the wider search found, with the hits of `own` that have a word of `asked` before it. They take half of the
 * `places` at most, so that what counts for the task stays in; the others follow.
 */
export function ownHitsFirst<
  Hit extends { readonly record: { readonly id: string; readonly content: string } },
>(asked: string, own: readonly Hit[], wide: readonly Hit[], places: number): Hit[] {
  const telling = tellingWords(asked);
  const named = own.filter(({ record }) => {
    const content = record.content.toLowerCase();
    const words = new Set(wordsIn(content));
    return telling.some((word) => (UNSPACED.test(word) ? content.includes(word) : words.has(word)));
  });
  const first = named.slice(0, Math.ceil(places / 2));
  const hits = new Map<string, Hit>();
  for (const hit of [...first, ...wide, ...named]) {
    if (!hits.has(hit.record.id)) hits.set(hit.record.id, hit);
  }
  return [...hits.values()];
}

/**
 * `hits` without what stands in the conversation already. Memory also keeps the messages of a chat, and a search with an earlier
 * message finds that message first: the model would be given it twice.
 */
export function notInConversation<Hit extends { readonly record: { readonly content: string } }>(
  input: Pick<RunInput, "history">,
  hits: readonly Hit[],
): Hit[] {
  const said = (input.history ?? []).map(({ content }) => conversationTurnText(content));
  return hits.filter(({ record }) => {
    const content = record.content.trim();
    return content === "" || !said.some((text) => text.includes(content));
  });
}
