// What was typed for one channel of the shared state, read as the value to send, or why it cannot be sent: one concern, pure. A channel
// that holds a text takes the words as they read; every other takes JSON, of the kind that its reducer adds or that it held before.
// Where the server hid a part of the shown value ("[redacted]"), that part sent back as it was shown stays as it is where it is clear
// which one it is (hidden-parts.ts, as the server decides it); the word anywhere else is refused here.

import type { StudioEntryStateChannel } from "@omega/studio-protocol/client";
import { jsonTypeOf, typeProblem } from "../fork/state-form.js";
import { isRecord } from "../util/shared-guards.js";
import { hiddenParts, hiddenPlaces, hiddenProblem, holdsHidden } from "./hidden-parts.js";
import { channelEffect } from "./state-edit-words.js";

export type ChannelValue =
  | { readonly empty: true }
  | { readonly problem: string }
  /** `kept`: the hidden texts that stay as they are, by their path from the channel on. */
  | { readonly value: unknown; readonly kept: readonly string[] };

/** What a reducer that adds takes, said with the shape to type. */
const ADDS: Readonly<
  Record<string, { readonly fits: (value: unknown) => boolean; readonly words: string }>
> = {
  append: { fits: Array.isArray, words: 'a list in [ ], for example ["one more"]' },
  messages: { fits: Array.isArray, words: "a list of messages in [ ]" },
  sum: { fits: (value) => typeof value === "number", words: "a number" },
  merge: { fits: isRecord, words: 'an object in { }, for example {"name": "value"}' },
};

export function channelValue(
  channel: Pick<StudioEntryStateChannel, "name" | "reducer">,
  current: unknown,
  entered: string,
): ChannelValue {
  if (entered.trim() === "") return { empty: true };
  const { name, reducer } = channel;
  const replaces = channelEffect(reducer).effect === "replaces";
  let value: unknown;
  try {
    value = JSON.parse(entered);
  } catch {
    value = undefined;
  }
  if (replaces && typeof current === "string") value = typeof value === "string" ? value : entered;
  if (value === undefined)
    return { problem: `${name} isn't valid JSON. Check for a missing quote, comma or bracket.` };
  const adds = Object.hasOwn(ADDS, reducer) ? ADDS[reducer]! : undefined;
  if (adds !== undefined && !adds.fits(value)) return { problem: `${name} takes ${adds.words}.` };
  const wrong = replaces ? typeProblem(name, jsonTypeOf(current), value) : undefined;
  if (wrong !== undefined) return { problem: wrong };
  if (!holdsHidden(value)) return { value, kept: [] };
  // What a reducer adds stood nowhere before.
  const { lost } = hiddenParts(
    value,
    replaces || reducer === "merge" || reducer === "messages" ? current : undefined,
  );
  return lost.length > 0
    ? { problem: hiddenProblem(name, lost[0]!) }
    : { value, kept: hiddenPlaces(value, name) };
}
