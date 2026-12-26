// The words of a text in every script, for comparing two texts that a person or a model wrote: one concern, pure.

/** Letters and digits of every script. A mark belongs to the letter before it: a vowel in Hindi, a tone in Thai. */
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{Mn}\p{Mc}]*/gu;

/** Text of the scripts that put no space between two words. The group keeps it in `split`. */
const UNSPACED =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\u30fc]+)/u;

/** `text` in lower case, with one space for everything that is no letter and no digit. */
export function comparedText(text: string): string {
  const letters = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\u200b/g, " ")
    // What nobody sees (a soft hyphen, a joiner) cuts no word.
    .replace(/\p{Default_Ignorable_Code_Point}+/gu, "");
  return (letters.match(WORD) ?? []).join(" ");
}

/** The words of `text`. Text without spaces counts by its pairs of neighbouring letters. */
export function comparedWords(text: string): ReadonlySet<string> {
  const words = new Set<string>();
  for (const word of comparedText(text).split(" ")) {
    // Every second piece is text without spaces.
    word.split(UNSPACED).forEach((piece, at) => {
      const letters = at % 2 === 1 ? (piece.match(/\P{M}\p{M}*/gu) ?? []) : [piece];
      if (letters.length === 1 && piece.length > 0) words.add(piece);
      letters.slice(1).forEach((letter, before) => words.add(letters[before]! + letter));
    });
  }
  return words;
}
