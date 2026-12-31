import type { FolderKeys } from "./folder-question-keys.js";
import type { FolderBegun } from "./folder-question-words.js";
import { QUESTION_NEW_MS } from "./question-times.js";

/** What the first screen needs of the question about a folder. All the rest of it is loaded only where somebody is asked. */

/** At a start nothing that comes before the question has stood for this long (ms) says yes: people type into the box that was there. */
export const START_READABLE_MS = 600;

export const NO_KEY_YET: FolderKeys = {
  isNamed: false,
  isOwnGone: false,
  last: "words",
  typed: "",
  isByHand: false,
  begun: "",
  begunAt: Number.NEGATIVE_INFINITY,
  enterAt: Number.NEGATIVE_INFINITY,
};

/** A key that is held down has come again by then (ms), on every computer: the longest setting of a Mac is 1.8 s. */
const HELD_COMES_AGAIN_MS = 2_000;
/** The whole question waits for so long (ms) behind an Enter that has to stay alone. The same time as `ALONE_MS` of held-key.ts. */
const WAITS_ALONE_MS = 620;

/**
 * Whether the only key at the first screen was one Enter that came before a yes counted. "Yes" was marked by then, and below the question
 * stood what it means: before that an Enter answers nothing that a person has seen. Not one from right behind the question either: that one can
 * have been meant for the shell.
 */
export function hasEarlyEnter({
  since,
  stood,
  enterAt,
  enterRun,
  keys,
  choice,
}: FolderBegun): boolean {
  return (
    enterRun === "early" &&
    choice === undefined &&
    enterAt !== undefined &&
    stood !== undefined &&
    enterAt >= stood.since &&
    enterAt - since >= QUESTION_NEW_MS &&
    keys.typed === "" &&
    keys.chosen === undefined &&
    !keys.isOwnGone
  );
}

/**
 * The question for the chat that takes the place of the first screen. One Enter is enough, also an early one: it is handed on as a yes that
 * was taken there. The whole question still gives it only when it says the same as the first screen, when those words could be read, and
 * when no other key came until a key that is held down would have come again. Esc or any other key takes it back.
 */
export function withEarlyEnter(begun: FolderBegun): FolderBegun {
  const { enterAt, isYes } = begun;
  if (isYes === true || enterAt === undefined || !hasEarlyEnter(begun)) return begun;
  // While the chat was loaded nobody read the keys, so from here on it has to stay alone as well.
  const alone = Math.max(enterAt + HELD_COMES_AGAIN_MS - WAITS_ALONE_MS, Date.now());
  return {
    ...begun,
    isYes: true,
    says: undefined,
    enterRun: "again",
    // The question counts from this time, and takes one that is still to come for long ago.
    get enterAt() {
      return Math.min(alone, Date.now());
    },
  };
}
