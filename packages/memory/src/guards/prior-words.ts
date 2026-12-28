/**
 * Which older notes a new note can contradict at all. Every save is compared with every older note of its scope, and
 * cutting each of those texts into words and reading a claim out of it is nearly all the time that takes. What decides
 * is therefore worked out once per older note and kept for as long as the log holds that note. A note is left out only
 * when it cannot match; the full comparison in `contradiction.ts` decides about the rest. Internal to `@omega/memory`.
 */
import type { MemoryEvent } from "../event-log/types.js";
import { type ExtractedPlainClaim, extractPlainClaim } from "../memory-plain-contradictions.js";

/** What is kept of an older note: numbers in place of its words, so that it takes little room. */
interface PriorWords {
  /** The text all of this was read from. */
  readonly text: string;
  /** One number per different word. Two words can share a number, which can only let a note through. */
  readonly words: Uint16Array;
  readonly first: number;
  readonly second: number;
  /** The claim of the text, read when it is first asked for; `null` when the text makes none. */
  claim?: ExtractedPlainClaim | null;
}

const kept = new WeakMap<MemoryEvent, PriorWords>();

/** The words of a new note, and how it is compared. */
export interface PriorFilterInput {
  readonly tokens: readonly string[];
  readonly claim: ExtractedPlainClaim | undefined;
  readonly normalizeTokens: (text: string) => readonly string[];
  /** The least overlap (Jaccard) that counts for two notes, and for two notes with the same first two words. */
  readonly leastOverlap: number;
  readonly leastOverlapSameStart: number;
}

/** What an older note can still match: by its words, by its claim (then `claim` is set), or `undefined` for neither. */
export interface PriorMatch {
  readonly byWords: boolean;
  readonly claim: ExtractedPlainClaim | undefined;
}

export function createPriorFilter(
  input: PriorFilterInput,
): (event: MemoryEvent, text: string) => PriorMatch | undefined {
  const { claim, normalizeTokens } = input;
  const own = new Uint8Array(1 << 16); // 1 at the number of each word of the new note
  for (const token of input.tokens) own[numberOf(token)] = 1;
  const ownSize = new Set(input.tokens).size;
  const [first, second] = [numberOf(input.tokens[0] ?? ""), numberOf(input.tokens[1] ?? "")];
  const subject = claim === undefined ? [] : normalizeTokens(claim.subject).map(numberOf);

  return (event, text) => {
    let prior = kept.get(event);
    if (prior === undefined || prior.text !== text) {
      prior = wordsOf(text, normalizeTokens(text));
      kept.set(event, prior);
    }
    const sameStart = prior.first === first && prior.second === second;
    const least = sameStart ? input.leastOverlapSameStart : input.leastOverlap;
    const byWords = canOverlap(own, ownSize, prior.words, least);
    let priorClaim: ExtractedPlainClaim | undefined;
    if (claim !== undefined && subject.every((word) => prior.words.includes(word))) {
      if (prior.claim === undefined) prior.claim = extractPlainClaim({ content: text }) ?? null;
      if (prior.claim?.key === claim.key && prior.claim.value !== claim.value)
        priorClaim = prior.claim;
    }
    return byWords || priorClaim !== undefined ? { byWords, claim: priorClaim } : undefined;
  };
}

function wordsOf(text: string, tokens: readonly string[]): PriorWords {
  return {
    text,
    words: Uint16Array.from(new Set(tokens), numberOf),
    first: numberOf(tokens[0] ?? ""),
    second: numberOf(tokens[1] ?? ""),
  };
}

/** Whether shared / all words can reach `least`: false as soon as too many words of the older note are not shared. */
function canOverlap(own: Uint8Array, ownSize: number, prior: Uint16Array, least: number): boolean {
  // shared / (own + prior - shared) >= least, solved for shared; a hair less, so that rounding never leaves a note out
  const needed = (least * (ownSize + prior.length)) / (1 + least) - 1e-6;
  if (ownSize < needed) return false;
  let possible = prior.length;
  for (let at = 0; possible >= needed; at += 1) {
    if (at === prior.length) return true;
    possible -= 1 - own[prior[at]!]!;
  }
  return false;
}

/** FNV-1a, folded to 16 bits. */
function numberOf(word: string): number {
  let hash = 0x811c9dc5;
  for (let at = 0; at < word.length; at += 1)
    hash = Math.imul(hash ^ word.charCodeAt(at), 0x01000193);
  return (hash ^ (hash >>> 16)) & 0xffff;
}
