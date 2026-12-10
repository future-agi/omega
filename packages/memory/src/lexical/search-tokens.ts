/**
 * One search's token memo. Within a single store search the keyword leg, query morphology, the rank tie-break and
 * echo demotion all read the same records' lexical tokens and stems. This memo computes each text's distinct
 * `lexicalTokens` and each word's `stemLexicalToken` once for that search.
 *
 * SCOPE. A memo is created inside one search and dropped with it. It is not shared between searches, stores or
 * tenants, so it holds only text that search had already admitted. The values are pure functions of the text, so a
 * search with the memo returns exactly the bytes it returned without it.
 */
import { stemLexicalToken } from "./bm25.js";
import { lexicalTokens } from "./tokenize.js";

export interface MemorySearchTokens {
  /** `stemLexicalToken(word)`, computed once per distinct word in this search. */
  stem(word: string): string;
  /** The distinct `lexicalTokens` of `text`, in first-seen order. */
  words(text: string): ReadonlySet<string>;
  /** The distinct stems of `words(text)`, in first-seen order. */
  stems(text: string): ReadonlySet<string>;
  /**
   * Membership in a record's tokens (its content, then its tags joined by spaces), stemmed when `stem`: the same set
   * `lexicalTokens(`${content} ${tags.join(" ")}`)` gives, read without building the union.
   */
  recordHas(content: string, tags: readonly string[], stem: boolean): (token: string) => boolean;
  /** A record's distinct tokens (content, then tags), stemmed when `stem`, in the order that same text gives them. */
  recordTokens(content: string, tags: readonly string[], stem: boolean): ReadonlySet<string>;
}

export function createMemorySearchTokens(): MemorySearchTokens {
  const stemByWord = new Map<string, string>();
  const wordsByText = new Map<string, ReadonlySet<string>>();
  const stemsByText = new Map<string, ReadonlySet<string>>();
  const stem = (word: string): string => {
    let value = stemByWord.get(word);
    if (value === undefined) {
      value = stemLexicalToken(word);
      stemByWord.set(word, value);
    }
    return value;
  };
  const words = (text: string): ReadonlySet<string> => {
    let value = wordsByText.get(text);
    if (value === undefined) {
      value = new Set(lexicalTokens(text));
      wordsByText.set(text, value);
    }
    return value;
  };
  const stems = (text: string): ReadonlySet<string> => {
    let value = stemsByText.get(text);
    if (value === undefined) {
      const set = new Set<string>();
      for (const word of words(text)) set.add(stem(word));
      value = set;
      stemsByText.set(text, value);
    }
    return value;
  };
  // Content and tags tokenize separately: the space between them is a word boundary on both lexical paths, so their
  // union is the token set of the joined text, in the same first-seen order.
  const parts = (content: string, tags: readonly string[], stem: boolean): readonly [ReadonlySet<string>, ReadonlySet<string>] => {
    const tagText = tags.join(" ");
    return stem ? [stems(content), stems(tagText)] : [words(content), words(tagText)];
  };
  return {
    stem,
    words,
    stems,
    recordHas(content, tags, stem) {
      const [inContent, inTags] = parts(content, tags, stem);
      return inTags.size === 0 ? (token) => inContent.has(token) : (token) => inContent.has(token) || inTags.has(token);
    },
    recordTokens(content, tags, stem) {
      const [inContent, inTags] = parts(content, tags, stem);
      if (inTags.size === 0) return inContent;
      const all = new Set(inContent);
      for (const token of inTags) all.add(token);
      return all;
    }
  };
}
