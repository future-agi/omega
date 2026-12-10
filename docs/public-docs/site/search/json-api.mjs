/**
 * @module search/json-api
 *
 * The search JSON API (docs v2 A4.6 item 4, AR-10, and P11: "search ranking equal across
 * site, MCP and JSON"): `api/search.json`, the site's whole search index in one JSON
 * file, and the Node functions that search it with the ranking code the search dialog
 * runs (search/query.mjs, which `search/engine.js` ships). A tool that reads the built
 * site, such as the local docs MCP server (packet AX1), searches through here, so its
 * ranking cannot drift from the site's. tests/search-additions.test.mjs checks that the
 * three agree.
 *
 * The file (`v` 3; version 2 kept every term in the shard of its first two characters,
 * and version 1 stored each posting list as an array of numbers):
 *   meta    the index metadata, as in `search/meta.js` (search/index.mjs), with `split`,
 *           the prefixes whose terms are sharded by more characters;
 *   shards  { <shard key>: { <term>: <postings> } }, as in `search/t-*.js` (decode a
 *           shard with decodeShard from search/query.mjs; termShard there finds a
 *           term's shard key);
 *   docs    for each page, its section rows [heading, anchor, parent heading, lead], as
 *           in `search/d-<page>.js`;
 *   facets  the facet data of search/facets.mjs ({ facets, pages }).
 *
 * searchApi(openSearchApi(json), query, options) returns what the dialog would show, as
 * data, with paths from the site root:
 *   { complete, words, phrasings,
 *     pages: [{ title, path, crumb, score, facets, hits: [{ title, path, parent, lead, score }] }] }
 * Options: `alternatives` (up to three rephrasings, merged by search/alternatives.mjs),
 * `limit` (result pages, default 10), `hits` (per page, default 3) and `filter`
 * ({ tab, type, evidence, appliesTo }, each a label or a metadata value; an unknown value
 * matches nothing). With no alternatives and no filter, the order is the dialog's.
 */

import { rankAll } from "./alternatives.mjs";
import { facetKeeps, facetValues } from "./facets.mjs";
import { decodeShard, describe, indexView } from "./query.mjs";

/** Where the file is written, from the site root. */
export const SEARCH_API_PATH = "api/search.json";

/** The file's format version (3: shards may be split, `meta.split`). */
export const SEARCH_API_VERSION = 3;

/** The `filter` keys, in facet order (search/facets.mjs). */
export const FILTER_KEYS = ["tab", "type", "evidence", "appliesTo"];

const ABOUT =
  "Omega docs search index. Rank it with docs/public-docs/site/search/query.mjs (indexView, rank, describe), or search it with search/json-api.mjs; the site's search dialog runs the same code.";

/** The JSON API's data for an index built by search/extended.mjs. */
export function searchApiData(index) {
  return {
    v: SEARCH_API_VERSION,
    about: ABOUT,
    meta: index.meta,
    shards: Object.fromEntries(index.shards),
    docs: index.pageDocs,
    facets: { facets: index.extra.facets, pages: index.extra.pages }
  };
}

/** The text of `api/search.json`. */
export function searchApiText(index) {
  return `${JSON.stringify(searchApiData(index))}\n`;
}

/** The parsed file, ready to search: shards are decoded on first use. */
export function openSearchApi(data) {
  if (!data || data.v !== SEARCH_API_VERSION) throw new Error(`${SEARCH_API_PATH}: expected format v ${SEARCH_API_VERSION}`);
  const decoded = new Map();
  const view = indexView(data.meta, (key) => {
    if (!decoded.has(key)) decoded.set(key, data.shards[key] ? decodeShard(data.shards[key]) : null);
    return decoded.get(key);
  });
  return { data, view };
}

/** The index of a facet value given as its label or its metadata value (case-insensitive), or -1. */
export function facetIndex(facets, facet, text) {
  const [, labels, values] = facets.facets[facet];
  const wanted = String(text).toLowerCase();
  return labels.findIndex((label, at) => label.toLowerCase() === wanted || String(values[at]).toLowerCase() === wanted);
}

/** The selected facet indexes for a `filter`, or null when it names a value no page has. */
function selection(facets, filter) {
  const selected = [];
  for (const [facet, key] of FILTER_KEYS.entries()) {
    const wanted = filter[key];
    if (wanted === undefined || wanted === null || wanted === "") {
      selected.push(-1);
      continue;
    }
    const index = facetIndex(facets, facet, wanted);
    if (index < 0) return null;
    selected.push(index);
  }
  return selected;
}

/** Search the JSON API: see the module comment. */
export function searchApi(api, text, options = {}) {
  const { alternatives = [], limit = 10, hits = 3, filter = {} } = options;
  const { data, view } = api;
  const result = rankAll(view, text, alternatives);
  const selected = selection(data.facets, filter);
  const groups = selected ? result.pages.filter((group) => facetKeeps(data.facets, group.page, selected)).slice(0, limit) : [];
  const shown = groups.map((group) => ({ ...group, hits: group.hits.slice(0, hits) }));
  const described = describe(data.meta, (page) => data.docs[page] ?? null, { pages: shown });
  const labels = (group, facet) => facetValues(data.facets, group.page, facet).map((value) => data.facets.facets[facet][2][value]);
  return {
    complete: result.complete,
    words: result.words,
    phrasings: result.phrasings,
    pages: described.map((page, at) => ({
      title: page.title,
      path: page.path,
      crumb: page.crumb,
      score: shown[at].score,
      facets: {
        tab: labels(shown[at], 0)[0] ?? "",
        type: labels(shown[at], 1)[0] ?? "",
        evidence: labels(shown[at], 2)[0] ?? "",
        appliesTo: labels(shown[at], 3)
      },
      hits: page.hits.map((hit, index) => ({ ...hit, score: shown[at].hits[index].score }))
    }))
  };
}
