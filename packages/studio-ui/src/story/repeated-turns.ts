// Which turns of the story repeat an earlier one: one concern, pure. A Chat retry is a new run with no lineage whose
// input keeps the chat turn id of the reply it repeats (studio chat/send.ts), so it reads as a turn of its own; its
// label says "Repeated from Turn 1" (TurnView), naming the first shown turn that holds the same chat turn id.

import { chatTurnId } from "../chat/chat-turn.js";

/** For each shown turn whose input repeats an earlier shown turn's chat turn id: its number, mapped to that earlier turn's. */
export function repeatedTurns(shown: readonly { readonly number: number; readonly input: unknown }[]): ReadonlyMap<number, number> {
  const first = new Map<string, number>();
  const repeats = new Map<number, number>();
  for (const { number, input } of shown) {
    const id = chatTurnId(input);
    if (id === undefined) continue;
    const earlier = first.get(id);
    if (earlier === undefined) first.set(id, number);
    else if (earlier < number) repeats.set(number, earlier);
  }
  return repeats;
}
