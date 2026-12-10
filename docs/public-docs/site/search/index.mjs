/**
 * @module search
 *
 * Site search: the index (built here, at build time), the query (search/query.mjs,
 * which runs in the browser) and the search dialog (search/client.js). Nothing of it
 * loads with a page: the site script (assets/js/40-search.js) loads `search/engine.js`
 * the first time a reader opens search (Cmd/Ctrl-K, `/`, the header search box, any
 * `[data-omega-search]` element, or a `?q=` in the page URL), and the engine then loads
 * only the index files the query needs. Every file is a classic script that calls
 * `OmegaSearch.add(name, data)`, because a <script src> works from `file://`, where
 * `fetch` does not.
 *
 * The index is one entry ("doc") per heading section (search/sections.mjs), numbered
 * in sidebar order. Files, under `search/` in the output (search/files.mjs writes them):
 *   meta.js     { v, docs, shards, split, pages, help }: `pages` are [title, path, crumb, firstDoc,
 *               demoted] in sidebar order (a page's docs run from its firstDoc to the next
 *               page's), `shards` the shard keys that exist, `help` the [label, path] of
 *               the Troubleshooting and FAQ pages the "no results" message offers;
 *   t-<key>.js  one shard per first two characters of a term: { term: postings }, the
 *               postings one string (search/query.mjs, encodePostings). A prefix whose
 *               shard would weigh more than SHARD_BYTES is split by its next character,
 *               again and again until each shard is under it or holds a single term
 *               (shardPostings); `meta.split` lists the split prefixes, so a query loads
 *               `t-res.js` for `result` rather than every term starting `re`;
 *   d-<page>.js the page's sections: [heading, anchor, parent heading, lead], one per doc,
 *               loaded only for pages in the results;
 *   engine.js   search/tokenize.mjs + search/query.mjs + search/client.js (search/engine.mjs).
 *
 * A posting's score is the sum of the weights of the fields its term appears in:
 * title 10, heading path 6, identifiers 5, body 1 (2 when the term occurs 3+ times),
 * plus 3 for a name the section defines (search/sections.mjs), so the env reference's
 * `OMEGA_OFFLINE` row outranks a page that only sets the variable. The most a posting
 * can score is 26, so a posting is one number: gap to the previous doc x 32 + score.
 * A term's postings are stored as one string of base-32 digits (encodePostings in
 * search/query.mjs), which takes about a third less than a JSON array of numbers.
 */

import { pageSections } from "./sections.mjs";
import { POSTING_SCORES, encodePostings } from "./query.mjs";
import { expandWord, shardKey } from "./tokenize.mjs";

export const FIELD_WEIGHTS = { title: 10, path: 6, idents: 5, defs: 3, body: 1 };

/** The index format: 2 since shards may be split (`meta.split`). */
export const INDEX_VERSION = 2;

/**
 * The most a shard's terms and postings may weigh, in bytes of JSON, before its prefix is
 * split by the next character. A first search downloads one shard per word, so this bounds
 * what a word costs, except for a typo, which loads every shard of its first two characters.
 */
export const SHARD_BYTES = 24 * 1024;

/**
 * Pages whose results rank lower, by slug: contributing and background pages, and the generated
 * `-options` pages, which list every option of a component and so match a one-word query
 * (`tools`, `approvals`, `docker`) ahead of the page that explains the component.
 */
export const DEMOTED_PAGES = [/^contributing\//, /^help\/background\//, /-options$/];

/** The pages a "no results" message suggests: the first slug of each list that exists. */
export const HELP_PAGES = [
  ["Troubleshooting", ["help/troubleshooting/index", "help/troubleshooting", "troubleshooting"]],
  ["FAQ", ["help/faq", "faq"]]
];

/** The score of every term of one section: the sum of the weights of the fields it appears in. */
export function scoreTerms(fields) {
  const scores = new Map();
  const bump = (term, weight) => scores.set(term, (scores.get(term) ?? 0) + weight);
  for (const field of ["title", "path", "idents", "defs"]) {
    const terms = new Set(fields[field].flatMap(expandWord));
    for (const term of terms) bump(term, FIELD_WEIGHTS[field]);
  }
  const counts = new Map();
  for (const term of fields.body.flatMap(expandWord)) counts.set(term, (counts.get(term) ?? 0) + 1);
  for (const [term, count] of counts) bump(term, FIELD_WEIGHTS.body * (count >= 3 ? 2 : 1));
  for (const [term, score] of scores) if (score >= POSTING_SCORES) throw new Error(`search: "${term}" scores ${score}, over ${POSTING_SCORES - 1}`);
  return scores;
}

/**
 * Group the postings (term -> [doc, score, ...]) into shards: `{ shards, split }`, where
 * `shards` maps each shard key to { term: encoded postings } in key order and `split` lists,
 * in order, the prefixes split because their shard would weigh more than `limit` bytes. A
 * split prefix's shard, when it exists, holds only the term equal to the prefix. Both index
 * builders (this module and search/extended.mjs) group their shards here.
 */
export function shardPostings(postings, limit = SHARD_BYTES) {
  const byKey = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
  const weight = (list) => list.reduce((sum, [term, text]) => sum + JSON.stringify(term).length + text.length + 4, 0);
  const found = new Map();
  const split = [];
  const place = (key, length, list) => {
    const longer = list.filter(([term]) => Array.from(term).length > length);
    if (weight(list) <= limit || longer.length === 0) {
      found.set(key, Object.fromEntries(list));
      return;
    }
    split.push(key);
    const own = list.filter(([term]) => Array.from(term).length <= length);
    if (own.length > 0) found.set(key, Object.fromEntries(own));
    const groups = new Map();
    for (const entry of longer) {
      const next = Array.from(entry[0]).slice(0, length + 1).join("");
      if (!groups.has(next)) groups.set(next, []);
      groups.get(next).push(entry);
    }
    for (const [next, group] of groups) place(next, length + 1, group);
  };
  const families = new Map();
  for (const term of [...postings.keys()].sort(byKey)) {
    const key = shardKey(term);
    if (!families.has(key)) families.set(key, []);
    families.get(key).push([term, encodePostings(postings.get(term))]);
  }
  for (const [key, list] of families) place(key, Array.from(key).length, list);
  return { shards: new Map([...found.entries()].sort(([left], [right]) => byKey(left, right))), split: split.sort(byKey) };
}

/** Each page's top-level sidebar group title (the first part of a result's breadcrumb). */
function groupTitles(groups) {
  const titles = new Map();
  const walk = (items, title) => {
    for (const item of items) {
      if (item.items) walk(item.items, title);
      else titles.set(item.page.slug, title);
    }
  };
  for (const group of groups) walk(group.items, group.tab ?? group.title);
  return titles;
}

/**
 * Build the index from the rendered pages in sidebar order.
 *
 * @param {{ sequence: Array<{ slug: string, title: string, markdown: string, headings: any[] }>, groups: any[] }} site
 * @returns {{ meta: object, shards: Map<string, Record<string, number[]>>, pageDocs: string[][][], docCount: number }}
 */
export function buildSearchIndex({ sequence, groups }) {
  const crumbs = groupTitles(groups);
  const slugs = new Set(sequence.map((page) => page.slug));
  const pages = [];
  const pageDocs = [];
  const postings = new Map();
  let doc = 0;
  for (const page of sequence) {
    const demoted = DEMOTED_PAGES.some((pattern) => pattern.test(page.slug)) ? 1 : 0;
    pages.push([page.title, `${page.slug}.html`, crumbs.get(page.slug) ?? "", doc, demoted]);
    const rows = [];
    for (const section of pageSections(page)) {
      for (const [term, score] of scoreTerms(section.fields)) {
        let list = postings.get(term);
        if (!list) postings.set(term, (list = []));
        list.push(doc, score);
      }
      rows.push([section.heading, section.id, section.parents.at(-1) ?? "", section.lead]);
      doc += 1;
    }
    pageDocs.push(rows);
  }

  const { shards, split } = shardPostings(postings);
  const help = HELP_PAGES.flatMap(([label, candidates]) => {
    const slug = candidates.find((candidate) => slugs.has(candidate));
    return slug ? [[label, `${slug}.html`]] : [];
  });
  const meta = { v: INDEX_VERSION, docs: doc, shards: [...shards.keys()], split, pages, help };
  return { meta, shards, pageDocs, docCount: doc };
}
