/**
 * @module search/query
 *
 * Running a query against the index: which index terms each query word matches, which
 * sections match every word, and in what order they rank. Shared by the tests (Node)
 * and the browser: search/engine.mjs ships this file's source inside `search/engine.js`,
 * so the rules of search/tokenize.mjs apply here too.
 *
 * A query word matches an index term when it is (quality in brackets):
 *   - the same term [1];
 *   - its singular or plural (`handler` / `handlers`, `policy` / `policies`) [0.9];
 *   - for the LAST word while it is still being typed (no space after it yet): any term
 *     it starts [0.7];
 *   - only when neither of the first two exists: a term one edit away for words of 5+
 *     characters [0.6], or two edits away for 8+ [0.4]. An edit is an insertion, a
 *     deletion, a substitution, or swapping two neighbours. Terms are looked up among the
 *     terms that share the word's first two characters, so a typo in the first two
 *     characters is not corrected.
 *
 * Every word must match, in any order. A section's score is the sum, over the words, of
 * the best (posting score x match quality); the posting score already holds the field
 * weights (search/sections.mjs). Pages marked `demoted` in the meta (contributing and
 * background pages) score half. Results are grouped by page: a page ranks by its best
 * section, ties go to the earlier page in the sidebar. When no section matches every
 * word, the sections that match the most words come back with `complete: false`.
 *
 * The index as a query sees it (`view`, from indexView):
 *   view.meta        the meta file: { v, docs, shards, split, pages: [[title, path, crumb, firstDoc, demoted], ...], help }
 *   view.vocab(key)  the decoded shard for a shard key (term -> [doc, score, doc, score, ...]), or null
 *
 * Shards. A term lives in the shard of its first two characters, unless that prefix is in
 * `meta.split`: a prefix whose terms would make one heavy file is split by the next
 * character, and so on down (search/index.mjs, shardPostings). The shard of a split prefix
 * itself holds only the term equal to it. termShard finds a term's shard; wordShards lists
 * the shards one query word is matched against: the shards of its spellings, every shard
 * under it for a prefix, and, only when no spelling exists and the word may be a typo,
 * every shard of its first two characters. So a split index ranks exactly as an unsplit one,
 * and a word downloads only the part of the index it can match. neededShards runs before
 * the shards are loaded; called again with the loaded view, it adds the typo shards, and a
 * caller loads until it asks for nothing new (search/client.js).
 */

import { queryTerms, shardKey } from "./tokenize.mjs";

export const MATCH_QUALITY = { exact: 1, variant: 0.9, prefix: 0.7, typo1: 0.6, typo2: 0.4 };
export const DEMOTED_FACTOR = 0.5;

/** A stored posting is `gap to the previous doc x POSTING_SCORES + score` (scores are below it). */
export const POSTING_SCORES = 32;

/**
 * A term's stored postings are one string: each posting's number in base 32, most significant
 * digit first, one character of POSTING_DIGITS per digit. Every digit but a posting's last comes
 * from the upper half (32 added), so the string needs no separators. The characters are safe in
 * JSON and in a URL. The low digit of a posting is its score, because POSTING_SCORES is 32.
 */
export const POSTING_DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
const POSTING_DIGIT_VALUES = Object.create(null);
for (let digit = 0; digit < POSTING_DIGITS.length; digit += 1) POSTING_DIGIT_VALUES[POSTING_DIGITS[digit]] = digit;

/** Encode one term's postings, `[doc, score, doc, score, ...]` with docs ascending, as stored. */
export function encodePostings(list) {
  let text = "";
  for (let index = 0, previous = 0; index < list.length; index += 2) {
    let value = (list[index] - previous) * POSTING_SCORES + list[index + 1];
    previous = list[index];
    let digits = POSTING_DIGITS[value % 32];
    for (value = Math.floor(value / 32); value > 0; value = Math.floor(value / 32)) digits = POSTING_DIGITS[32 + (value % 32)] + digits;
    text += digits;
  }
  return text;
}

/** Edits a word of this length may be away from a term: 1 from 5 characters, 2 from 8. */
export function typosAllowed(length) {
  return length >= 8 ? 2 : length >= 5 ? 1 : 0;
}

/** Edit distance with neighbour swaps (optimal string alignment); `max + 1` once it is over `max`. */
export function editDistance(left, right, max) {
  if (Math.abs(left.length - right.length) > max) return max + 1;
  let before = null;
  let previous = [];
  for (let column = 0; column <= right.length; column += 1) previous[column] = column;
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    let rowBest = row;
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      let value = Math.min(previous[column] + 1, current[column - 1] + 1, previous[column - 1] + cost);
      if (row > 1 && column > 1 && left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]) {
        value = Math.min(value, before[column - 2] + 1);
      }
      current[column] = value;
      if (value < rowBest) rowBest = value;
    }
    if (rowBest > max) return max + 1;
    before = previous;
    previous = current;
  }
  return previous[right.length];
}

/** The words of a query: `{ term, prefix }`, where only the last word, still being typed, is a prefix. */
export function parseQuery(text) {
  const terms = queryTerms(text);
  const typing = !/\s$/.test(String(text));
  return terms.map((term, index) => ({ term, prefix: typing && index === terms.length - 1 }));
}

/** Singular and plural spellings of a term. */
export function termVariants(term) {
  const variants = [term + "s", term + "es"];
  if (/[^aeiou]y$/.test(term)) variants.push(term.slice(0, -1) + "ies");
  if (term.length > 4 && /ies$/.test(term)) variants.push(term.slice(0, -3) + "y");
  if (term.length > 4 && /(s|x|z|ch|sh)es$/.test(term)) variants.push(term.slice(0, -2));
  if (term.length > 3 && /[^s]s$/.test(term)) variants.push(term.slice(0, -1));
  return variants;
}

/** The terms of a shard one query word matches: `[{ token, quality }]`, best first. */
export function matchWord(word, vocab) {
  const found = [];
  const seen = Object.create(null);
  const add = (token, quality) => {
    if (seen[token] === true || !(token in vocab)) return;
    seen[token] = true;
    found.push({ token, quality });
  };
  const term = word.term;
  add(term, MATCH_QUALITY.exact);
  termVariants(term).forEach((variant) => add(variant, MATCH_QUALITY.variant));
  const certain = found.length > 0;
  if (word.prefix) {
    for (const token in vocab) if (token.length > term.length && token.indexOf(term) === 0) add(token, MATCH_QUALITY.prefix);
  }
  const max = certain ? 0 : typosAllowed(term.length);
  if (max > 0) {
    for (const token in vocab) {
      if (seen[token] === true) continue;
      const distance = editDistance(term, token, max);
      if (distance <= max) add(token, distance === 1 ? MATCH_QUALITY.typo1 : MATCH_QUALITY.typo2);
    }
  }
  return found;
}

/** Decode a shard file's data (term -> stored postings) into term -> [doc, score, doc, score, ...]. */
export function decodeShard(data) {
  const vocab = Object.create(null);
  Object.keys(data).forEach((token) => {
    const encoded = data[token];
    const postings = [];
    let doc = 0;
    let value = 0;
    for (let index = 0; index < encoded.length; index += 1) {
      const digit = POSTING_DIGIT_VALUES[encoded[index]];
      if (digit === undefined) throw new Error("search: the postings of \"" + token + "\" hold a character that is not a digit");
      value = value * 32 + (digit % 32);
      if (digit < 32) {
        doc += Math.floor(value / POSTING_SCORES);
        postings.push(doc, value % POSTING_SCORES);
        value = 0;
      }
    }
    vocab[token] = postings;
  });
  return vocab;
}

/** The index as rank() reads it; `shardFor(key)` returns a decoded shard (or null when not loaded). */
export function indexView(meta, shardFor) {
  const known = Object.create(null);
  meta.shards.forEach((key) => {
    known[key] = true;
  });
  return { meta, vocab: (key) => (known[key] === true ? shardFor(key) || null : null) };
}

/** The shard a term lives in: its first two characters, one more for each split prefix it extends. */
export function termShard(meta, term) {
  const characters = Array.from(term);
  const split = meta.split || [];
  let length = 2;
  while (length < characters.length && split.indexOf(characters.slice(0, length).join("")) >= 0) length += 1;
  return characters.slice(0, length).join("");
}

/**
 * The shard keys one query word is matched against, among those the index has, in a fixed
 * order. `vocabOf(key)` is the decoded shard, or null while it is not loaded: until the
 * spellings' shards are loaded, the typo shards cannot be decided and are left out.
 */
export function wordShards(meta, word, vocabOf) {
  const family = shardKey(word.term);
  const has = (key) => meta.shards.indexOf(key) >= 0;
  if ((meta.split || []).indexOf(family) < 0) return has(family) ? [family] : [];
  const keys = [];
  const add = (key) => {
    if (has(key) && keys.indexOf(key) < 0) keys.push(key);
  };
  const spellings = [word.term].concat(termVariants(word.term)).filter((spelling) => shardKey(spelling) === family);
  spellings.forEach((spelling) => add(termShard(meta, spelling)));
  if (word.prefix) {
    add(termShard(meta, word.term));
    if (meta.split.indexOf(word.term) >= 0) meta.shards.forEach((key) => {
      if (key.indexOf(word.term) === 0) add(key);
    });
  }
  if (typosAllowed(word.term.length) > 0) {
    let certain = false;
    let decided = true;
    spellings.forEach((spelling) => {
      const key = termShard(meta, spelling);
      if (!has(key)) return;
      const vocab = vocabOf(key);
      if (!vocab) decided = false;
      else if (spelling in vocab) certain = true;
    });
    if (decided && !certain) meta.shards.forEach((key) => {
      if (key.indexOf(family) === 0) add(key);
    });
  }
  return keys;
}

/**
 * The shard keys a query needs, among those the index has. Without a view, what a first
 * load needs; with the view of what is loaded, also the typo shards that load shows are
 * needed. Load until it names no shard that is not loaded.
 */
export function neededShards(meta, text, view) {
  const vocabOf = view ? view.vocab : () => null;
  const keys = [];
  parseQuery(text).forEach((word) => {
    wordShards(meta, word, vocabOf).forEach((key) => {
      if (keys.indexOf(key) < 0) keys.push(key);
    });
  });
  return keys;
}

/** The terms of the shards a query word is matched against, as one vocabulary, or null. */
function wordVocab(view, word) {
  const keys = wordShards(view.meta, word, view.vocab);
  if (keys.length === 1) return view.vocab(keys[0]);
  if (keys.length === 0) return null;
  const vocab = Object.create(null);
  keys.forEach((key) => {
    const part = view.vocab(key);
    if (part) Object.keys(part).forEach((token) => {
      vocab[token] = part[token];
    });
  });
  return vocab;
}

/** The page (index into meta.pages) a section belongs to. */
export function pageOf(meta, doc) {
  let low = 0;
  let high = meta.pages.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (meta.pages[middle][3] <= doc) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** Rank the sections for a query: `{ words: [{ term, tokens }], complete, pages: [{ page, score, hits: [{ doc, score }] }] }`. */
export function rank(view, text) {
  const words = parseQuery(text);
  const result = { words: [], complete: true, pages: [] };
  if (words.length === 0) return result;
  const perWord = words.map((word) => {
    const vocab = wordVocab(view, word);
    const matches = vocab ? matchWord(word, vocab) : [];
    const best = new Map();
    matches.forEach((match) => {
      const postings = vocab[match.token];
      for (let index = 0; index < postings.length; index += 2) {
        const score = postings[index + 1] * match.quality;
        if (!(best.get(postings[index]) >= score)) best.set(postings[index], score);
      }
    });
    result.words.push({ term: word.term, tokens: matches.map((match) => match.token) });
    return best;
  });

  const counts = new Map();
  perWord.forEach((best) => best.forEach((score, doc) => counts.set(doc, (counts.get(doc) || 0) + 1)));
  let most = 0;
  counts.forEach((count) => {
    if (count > most) most = count;
  });
  if (most === 0) return result;
  result.complete = most === words.length;

  const groups = new Map();
  counts.forEach((count, doc) => {
    if (count !== most) return;
    const page = pageOf(view.meta, doc);
    let score = 0;
    perWord.forEach((best) => {
      score += best.get(doc) || 0;
    });
    if (view.meta.pages[page][4]) score *= DEMOTED_FACTOR;
    let group = groups.get(page);
    if (!group) groups.set(page, (group = { page, score: 0, hits: [] }));
    group.hits.push({ doc, score });
    if (score > group.score) group.score = score;
  });
  groups.forEach((group) => group.hits.sort((left, right) => right.score - left.score || left.doc - right.doc));
  result.pages = Array.from(groups.values()).sort((left, right) => right.score - left.score || left.page - right.page);
  return result;
}

/**
 * Results with their text: `[{ title, path, crumb, hits: [{ title, path, parent, lead }] }]`.
 * `docsFor(page)` returns the page's section table (search/d-<page>.js) or null when it
 * is not loaded; a section row is `[heading, anchor, parent heading, lead]`.
 */
export function describe(meta, docsFor, result, limit) {
  return result.pages.slice(0, limit || result.pages.length).map((group) => {
    const page = meta.pages[group.page];
    const docs = docsFor(group.page) || [];
    return {
      title: page[0],
      path: page[1],
      crumb: page[2],
      hits: group.hits.map((hit) => {
        const row = docs[hit.doc - page[3]] || [page[0], "", "", ""];
        return { title: row[0], path: row[1] ? page[1] + "#" + row[1] : page[1], parent: row[2], lead: row[3] };
      })
    };
  });
}
