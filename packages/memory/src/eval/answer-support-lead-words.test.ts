import { describe, expect, it } from "vitest";
import { hasAnswerSubjectSupport, stripSentenceInitialLeadWords } from "./answer-support-gate.js";

// stripSentenceInitialLeadWords was one replace with this pattern before. It is kept here only as the oracle the scan is
// compared with; on a long run of spaces and line breaks with no letter after it, it takes quadratic time.
const PREVIOUS_PATTERN = /(^|[.?!\n])([\s"'“‘([]*)([\p{L}\p{M}]+)/gu;

/**
 * The previous replace. Whether a word is a lead word is read from the function itself on the word alone, where it
 * opens the text, so the oracle follows the real list; the fixed cases below pin that list's use.
 */
const previousStrip = (text: string): string =>
  text.replace(PREVIOUS_PATTERN, (full, boundary: string, punct: string, word: string) =>
    stripSentenceInitialLeadWords(word) === "" ? `${boundary}${punct}` : full,
  );

/** Every string of 0 to `maxLength` symbols drawn from `alphabet`. */
function* allStrings(alphabet: readonly string[], maxLength: number): Generator<string> {
  let layer = [""];
  yield "";
  for (let length = 1; length <= maxLength; length += 1) {
    const next: string[] = [];
    for (const prefix of layer) for (const symbol of alphabet) next.push(prefix + symbol);
    yield* next;
    layer = next;
  }
}

/** A small fixed-seed generator (mulberry32), so every run draws the same strings. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// Lead words (so, Hi, ok), a word that is not one (x), a digit and a comma, the sentence ends, the line break, spaces
// and opening marks of the class, a combining mark, an astral letter (U+1D400), its two halves alone, and an emoji.
const SMALL = ["so", "Hi", "x", "1", ",", ".", "!", "\n", " ", "(", "\u0301", "\u{1D400}"];
const FULL = [
  ...SMALL,
  "ok",
  "?",
  "\u00a0",
  "\u3000",
  "\u2028",
  "\u2029",
  "\t",
  "\u201c",
  "\u2018",
  "[",
  "'",
  '"',
  "\uD835",
  "\uDC00",
  "\u{1F600}",
];

describe("stripSentenceInitialLeadWords", () => {
  it("drops lead words that open a sentence and keeps the rest", () => {
    expect(stripSentenceInitialLeadWords("so")).toBe("");
    expect(stripSentenceInitialLeadWords("Hi")).toBe("");
    expect(stripSentenceInitialLeadWords("x")).toBe("x");
    expect(stripSentenceInitialLeadWords("Hi, so what did Priya say? ok. Please tell me so")).toBe(
      ", so what did Priya say? .  tell me so",
    );
    expect(stripSentenceInitialLeadWords("so\n\n  (“recall the order")).toBe("\n\n  (“ the order");
    expect(stripSentenceInitialLeadWords("1so, x.so")).toBe("1so, x.");
  });

  it("gives the previous replace's text for every string of up to 5 symbols from a small alphabet", () => {
    let compared = 0;
    const differ: string[] = [];
    for (const text of allStrings(SMALL, 5)) {
      compared += 1;
      if (stripSentenceInitialLeadWords(text) !== previousStrip(text) && differ.length < 5)
        differ.push(JSON.stringify(text));
    }
    expect(compared).toBe(271_453);
    expect(differ).toEqual([]);
  }, 30_000);

  it("gives the previous replace's text for 100,000 seeded strings over the full alphabet", () => {
    const random = seeded(94);
    const differ: string[] = [];
    let stripped = 0;
    for (let n = 0; n < 100_000; n += 1) {
      let text = "";
      const length = 1 + Math.floor(random() * 14);
      for (let i = 0; i < length; i += 1) text += FULL[Math.floor(random() * FULL.length)]!;
      const expected = previousStrip(text);
      if (expected !== text) stripped += 1;
      if (stripSentenceInitialLeadWords(text) !== expected && differ.length < 5)
        differ.push(JSON.stringify(text));
    }
    expect(differ).toEqual([]);
    // The comparison can fail: a good share of the strings lose a word.
    expect(stripped).toBeGreaterThan(20_000);
  }, 30_000);

  it("reads 100,000 characters of spaces and line breaks with no letter after them within a second", () => {
    const text = `${"\n\t".repeat(50_000)}1`;
    const started = performance.now();
    expect(stripSentenceInitialLeadWords(text)).toBe(text);
    expect(hasAnswerSubjectSupport(text, ["a memory"])).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
