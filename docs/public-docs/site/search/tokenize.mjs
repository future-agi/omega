/**
 * @module search/tokenize
 *
 * Words and terms, shared by the index (built in Node) and the query (run in the
 * browser). search/engine.mjs ships this file's source text to the browser inside
 * `search/engine.js`, so the index and the query cannot tokenise differently.
 *
 * Rules for this file and search/query.mjs, because they run in both places:
 *   - imports only from each other, one `import { ... } from "./x.mjs";` per line: the
 *     engine puts both files in one scope and drops those lines;
 *   - only top-level declarations (`export` is stripped for the browser);
 *   - ES2018 syntax: no `??`, no `?.`;
 *   - comments on their own lines only (they are stripped for the browser).
 *
 * A WORD is an optional `--`, then letters, digits and underscores, joined by `.` or
 * `-`: `--trace-out`, `OMEGA_OFFLINE`, `app.runtime.run`, `gpt-4o-mini`, `emitMedia`.
 * A TERM is a lowercased word that is worth indexing (see keepTerm).
 */

export const WORD_PATTERN = /(?:--)?[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu;

export const STOP_WORDS = (
  "a an and are as at be been but by can do does for from has have if in into is it its " +
  "not of on or so than that the their then there these they this to was we were what when " +
  "where which will with you your"
).split(" ");

const STOP_SET = STOP_WORDS.reduce((set, word) => {
  set[word] = true;
  return set;
}, {});

/** The words of a text, in their original case. */
export function wordsOf(text) {
  return String(text).match(WORD_PATTERN) || [];
}

/**
 * Whether a lowercased term is indexed and queried: two characters or more, not a stop
 * word, and not a run of four or more digits (line numbers in citations).
 */
export function keepTerm(term) {
  return term.length >= 2 && STOP_SET[term] !== true && !/^\d{4,}$/.test(term);
}

/** The terms of a query, in order, without repeats: whole words, lowercased. */
export function queryTerms(text) {
  const seen = {};
  const terms = [];
  const words = wordsOf(text);
  for (let index = 0; index < words.length; index += 1) {
    const term = words[index].toLowerCase().replace(/^_+|_+$/g, "");
    if (keepTerm(term) && seen[term] !== true) {
      seen[term] = true;
      terms.push(term);
    }
  }
  return terms;
}

/** camelCase and PascalCase humps: `McpServerNotAllowedError` -> Mcp Server Not Allowed Error. */
export function camelParts(word) {
  return word
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .split(" ");
}

/**
 * The index terms of one word (original case): the whole word, and its parts. `--flags`
 * are also kept without the dashes; dotted names also keep their dotted tails
 * (`app.runtime.run` -> `runtime.run`); snake, kebab and dotted segments and camelCase
 * humps are each a term. A query matches any of them, so `emitMedia`, `emit media`,
 * `trace-out` and `--trace-out` all find what they name.
 */
export function expandWord(word) {
  const terms = [];
  const add = (term) => {
    const lower = term.toLowerCase().replace(/^_+|_+$/g, "");
    if (keepTerm(lower) && terms.indexOf(lower) < 0) terms.push(lower);
  };
  add(word);
  const bare = word.replace(/^--/, "");
  if (bare !== word) add(bare);
  const dotted = bare.split(".");
  for (let tail = 1; tail < dotted.length - 1; tail += 1) add(dotted.slice(tail).join("."));
  const segments = bare.split(/[._-]/);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segments.length > 1) add(segment);
    const humps = camelParts(segment);
    if (humps.length > 1) for (let hump = 0; hump < humps.length; hump += 1) add(humps[hump]);
  }
  return terms;
}

/** Whether a word from a code block names something: a flag, snake_case, camelCase or a dotted name. */
export function isIdentifier(word) {
  return (
    /^--\p{L}/u.test(word) ||
    /\p{L}_|_\p{L}/u.test(word) ||
    /\p{Ll}\p{Lu}/u.test(word) ||
    /[\p{L}_]\.[\p{L}_]/u.test(word)
  );
}

/** The shard a term lives in: its first two characters. */
export function shardKey(term) {
  return Array.from(term).slice(0, 2).join("");
}

/** The file name (without `.js`) of a shard: `t-ap`, `t---`; other characters are hex-escaped. */
export function shardName(key) {
  return "t-" + key.replace(/[^a-z0-9_-]/gu, (character) => "~" + character.codePointAt(0).toString(16));
}
