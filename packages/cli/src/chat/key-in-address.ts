/**
 * Whether a part of a web address carries a key. Addresses are made of words, in any language, with signs and numbers
 * between them (`berliner-wohnungsmarktbericht`, `summary-2025.pdf`). A key is long and mixes digits and letters as no
 * word does.
 */
import { redactSecretValuesInText, SECRET_VALUE_PATTERNS } from "@omega/core";
import { regExpMatch, regExpReplace, regExpTest } from "../own-fields.js";

/** Keys that show by how they begin. Behind `sk-` a word can stand too, so there it takes a long run with a digit in it. */
const KNOWN_KEY =
  /(?<![A-Za-z0-9])(?:sk-(?:[a-z]+-)*(?=[A-Za-z_]*\d)[A-Za-z0-9_]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})/u;
/**
 * The known kinds once more, for a key right behind letters or an underscore (`my_glpat-…`), where no word begins. Not the
 * general form of `sk-`, which `desk-organizer-…` has too: there the key itself has to show.
 */
const BEHIND_LETTERS: readonly RegExp[] = [
  ...SECRET_VALUE_PATTERNS.filter(
    ({ source }) => source.startsWith("\\b") && !source.startsWith("\\bsk-(?<!"),
  ).map(({ source, flags }) => new RegExp(source.slice(2), flags)),
  /sk-(?:[a-z]+-)*(?=[A-Za-z_]*\d)(?=[a-z\d_]*[A-Z])[A-Za-z0-9_]{20,}/u,
];
/** Alone, or with words behind it. At the end of a title it can be the number of an article: there the other rules decide. */
const UUID =
  /(?<![\da-f])[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?![\da-f])(?!(?<=[\p{L}\d][-_][\da-f-]{36})(?:\.\w{2,5})?$)/iu;
/**
 * The hash that a build puts into the name of a script, a style, a font or a picture: `index-BNb8AhJv.js`,
 * `main.3f2b8c1e7d44.chunk.css`, `logo-4a9b9e61-800x600.webp`. Letters of all kinds only as long as builds make them: a
 * longer mixture with such an ending is a key like any other.
 */
const BUILD_HASH =
  /(?<=^|[-._~@])(?:[\da-f]{8,20}|[A-Za-z\d]{8,10}|[\w-]{8})(?=(?:[-.](?:chunk|min|bundle|module|entry|legacy|esm|[sp]|\d+w|\d+x\d+))*\.(?:[mc]?js|css|map|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico)(?:\.map)?$)/u;
const WORDS = /[\p{L}\p{M}\p{Nd}]+/gu;
const RUNS = /\p{Nd}+|[\p{L}\p{M}]+/gu;
/** Hex of the length of a hash or a UUID; only digits are a number. */
const LONG_HEX = /^(?=.*[a-f])(?=.*\d)[a-f\d]{24,}$/iu;
/** The key of a licence, `A7K2B-9QXZ4-…`: four or more groups of one length, in capitals and digits. */
const IN_GROUPS =
  /^(?=.*[A-Z])(?=.*\d)(?:[A-Z\d]{4}(?:-[A-Z\d]{4}){3,}|[A-Z\d]{5}(?:-[A-Z\d]{5}){3,}|[A-Z\d]{6}(?:-[A-Z\d]{6}){3,})$/u;

/** A number, or letters written as one word is or as two (`apiUtils`). */
const PLAIN = /^(?:\p{Nd}+|\p{Lu}?\p{Ll}{2,}(?:\p{Lu}\p{Ll}{3,})*|\p{Lu}{3,})$/u;
const OF_ALL_KINDS = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/u;
const OF_BOTH_SIZES = /^(?=.*[a-z])(?=.*[A-Z])/u;
/** Signs that a password has between its letters and digits, and an address hardly ever. */
const SIGN_INSIDE = /[A-Za-z\d][!$*^#%&@|+=(){}<>[\]\\]+[A-Za-z\d]/u;

/** So long a part is no name of a page and no question, and every pattern below would read all of it. */
const LONGEST_PART = 4_000;

/**
 * `part`: what stands between two slashes, as the address has it, or a name or a value behind the `?` or the `#`.
 * `isLast`: it is the end of the path, where the name of a file stands.
 */
export function carriesKey(part: string, isLast = false): boolean {
  const text = readable(part);
  if (text.length < 12) return false;
  if (text.length > LONGEST_PART) return true;
  // What Omega hides everywhere as a key decides by itself, before any look at words.
  if (redactSecretValuesInText(text) !== text) return true;
  if (regExpTest(KNOWN_KEY, text) || regExpTest(IN_GROUPS, text)) return true;
  if (BEHIND_LETTERS.some((kind) => regExpTest(kind, text))) return true;
  return readings(text, isLast).some((words) => showsKey(text, words));
}

function showsKey(text: string, words: readonly string[]): boolean {
  const all = words.join("");
  if (regExpTest(LONG_HEX, all) || regExpTest(UUID, text) || isCut(words, all)) return true;
  const odd = words.filter((word) => !isWord(word));
  // The parts of an article number (`g614jv`, `16gb`) are short and of one case; the pieces of a key are not.
  const pieces = odd.filter(
    (word) =>
      word.length >= 8 ||
      (word.length >= 4 && regExpTest(/[a-z]/u, word) && regExpTest(/[A-Z]/u, word)),
  );
  const long = pieces.join("").length;
  if (long >= 16) return true;
  // A key or a password can have signs in it, which leave short pieces. Hardly one of them is a word by itself.
  const plain = words.filter((word) => regExpTest(PLAIN, word)).join("").length;
  if (plain * 3 <= all.length) {
    if (all.length >= 13 && regExpTest(OF_ALL_KINDS, all) && !isWord(all)) return true;
    if (all.length >= 8 && regExpTest(OF_BOTH_SIZES, all) && regExpTest(SIGN_INSIDE, text))
      return true;
  }
  // A short key, or one in pieces: then hardly anything else stands there but numbers.
  const oddLength = odd.join("").length;
  const rest = words.filter((word) => !regExpTest(/^\p{Nd}+$/u, word)).join("").length;
  return text.length >= 16 && oddLength * 3 > rest * 2 && (long >= 12 || odd.length > 3);
}

/** The words of a part. A file is read without the hash of a build, and with it too when its name does not look like one. */
function readings(text: string, isLast: boolean): readonly (readonly string[])[] {
  const all = regExpMatch(text, WORDS) ?? [];
  if (!isLast) return [all];
  const name = regExpMatch(regExpReplace(text, BUILD_HASH, ""), WORDS) ?? [];
  const isHalf = (word: string): boolean =>
    regExpTest(OF_BOTH_SIZES, word) &&
    (!isWord(word) || (word.length >= 6 && regExpTest(OF_ALL_KINDS, word)));
  return name.some(isHalf) ? [name, all] : [name];
}

/** A key that somebody cut into four or more pieces of one length; a sign of its own makes a piece shorter. */
function isCut(words: readonly string[], all: string): boolean {
  const longest = Math.max(0, ...words.map(({ length }) => length));
  const whole = words.filter(({ length }) => length === longest).length;
  if (words.length < 4 || longest < 3 || longest > 8 || whole * 3 < words.length * 2) return false;
  const mixed = regExpTest(/\p{L}/u, all) && regExpTest(/\p{Nd}/u, all);
  return all.length >= 18 && (mixed || regExpTest(/\p{Ll}\p{Lu}/u, all)) && !isWord(all);
}

/** Letters of other scripts stand in an address as `%D0%BC`. */
function readable(part: string): string {
  try {
    return decodeURIComponent(part).trim();
  } catch {
    return part.trim();
  }
}

/** A word, a number, or both together (`covid19`, `2025report`, `dellpro16laptop`). */
function isWord(token: string): boolean {
  const letters = (regExpMatch(token, /[\p{L}\p{M}]+/gu) ?? []).join("");
  const parts = regExpMatch(token, RUNS)?.length ?? 0;
  const digits = token.length - letters.length;
  if (letters === "") return token.length <= 24;
  if (digits === 0) return reads(token);
  if (!reads(letters)) return false;
  // One word or a few letters, and one number: `report20251226`, `S1090513826001972`.
  if (parts === 2) return digits <= 16;
  // In a key digits and letters change places all the time, in a name with numbers in it they do not.
  return token !== token.toUpperCase() && token.length >= parts * 4.25;
}

/** Letters that can be a word: capitals stand where words begin, and Latin ones have vowels. */
function reads(letters: string): boolean {
  if (letters.length < 5) return true;
  const humps = count(letters, /\p{Ll}\p{Lu}/gu);
  if (humps > 2 && letters.length < (humps + 1) * 4) return false;
  // `McDonalds` has one small letter alone between capitals; letters without a sense have many.
  const alone = count(letters, /(?<!\p{Ll})\p{Ll}(?!\p{Ll})/gu);
  if (humps > 2 && (alone > 2 || regExpTest(/[b-df-hj-np-tv-xz]{6}/iu, letters))) return false;
  const plain = letters.normalize("NFD");
  const latin = count(plain, /[a-z]/giu);
  if (latin < 5) return true;
  // So long a word is rare. In a real one the vowels are far more than the letters that few languages use often.
  if (latin >= 24 && (count(plain, /[aeiou]/giu) - count(plain, /[jkqvwxz]/giu)) * 7 < latin)
    return false;
  return count(plain, /[aeiouy]/giu) * 8 >= latin;
}

function count(text: string, letters: RegExp): number {
  return regExpMatch(text, letters)?.length ?? 0;
}
