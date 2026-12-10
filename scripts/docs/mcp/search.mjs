/**
 * @module docs-mcp/search
 *
 * `search_docs` runs the site's own search: the same index files the browser loads and the same
 * ranking code (`docs/public-docs/site/search/query.mjs`, imported, not copied). For one phrasing
 * the order of pages and of hits within a page is exactly the order the site's search dialog
 * shows, so the first hit here is the first hit a reader sees (the ranking-parity test holds this).
 *
 * With `alternatives` (at most 3 rephrasings from the calling agent) every phrasing is ranked on
 * its own and the sections are merged by their best score; pages then order by their best
 * section, ties to the earlier page in the sidebar, the same rule the site uses.
 *
 * Hits are flattened page by page, at most 3 per page (as the site shows them), after the
 * optional `tab` and `type` filters, and cut to `limit`.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import * as query from "../../../docs/public-docs/site/search/query.mjs";
import * as tokenize from "../../../docs/public-docs/site/search/tokenize.mjs";
import { parseIndexFile } from "./catalog.mjs";

/** Hits the site shows per page (search/client.js HITS_PER_PAGE). */
export const HITS_PER_PAGE = 3;

const shardCache = new Map();

/**
 * The index view `rank()` reads, with shards loaded from the site on first use. As in the
 * site's search dialog, a word that may be a typo needs more shards once its own are loaded,
 * so shards are loaded until the query asks for none that is not loaded.
 */
function viewFor(catalog, text) {
  const view = query.indexView(catalog.meta, (key) => shardCache.get(`${catalog.dir}\0${key}`));
  for (;;) {
    const missing = query.neededShards(catalog.meta, text, view).filter((key) => !shardCache.has(`${catalog.dir}\0${key}`));
    if (missing.length === 0) return view;
    for (const key of missing) {
      const name = tokenize.shardName(key);
      const file = path.join(catalog.dir, "search", `${name}.js`);
      shardCache.set(`${catalog.dir}\0${key}`, query.decodeShard(parseIndexFile(readFileSync(file, "utf8"), `search/${name}.js`)));
    }
  }
}

/** Forget loaded shards (after a rebuild). */
export function clearSearchCache() {
  shardCache.clear();
}

/** One phrasing ranked exactly as the site ranks it: `rank()`'s result. */
export function rankOne(catalog, text) {
  return query.rank(viewFor(catalog, text), text);
}

/** Merge the ranked results of several phrasings: best score per section, then pages by best section. */
export function mergeResults(results) {
  if (results.length === 1) return results[0];
  const best = new Map();
  const pageOf = new Map();
  for (const result of results) {
    for (const group of result.pages) {
      for (const hit of group.hits) {
        if (!(best.get(hit.doc) >= hit.score)) best.set(hit.doc, hit.score);
        pageOf.set(hit.doc, group.page);
      }
    }
  }
  const groups = new Map();
  for (const [doc, score] of best) {
    const page = pageOf.get(doc);
    let group = groups.get(page);
    if (!group) groups.set(page, (group = { page, score: 0, hits: [] }));
    group.hits.push({ doc, score });
    if (score > group.score) group.score = score;
  }
  groups.forEach((group) => group.hits.sort((left, right) => right.score - left.score || left.doc - right.doc));
  return {
    words: results.flatMap((result) => result.words),
    complete: results.some((result) => result.complete),
    pages: [...groups.values()].sort((left, right) => right.score - left.score || left.page - right.page)
  };
}

/**
 * Search the site.
 *
 * @param {object} catalog  from loadCatalog
 * @param {{ query: string, alternatives?: string[], tab?: string, type?: string, limit?: number }} request
 * @returns {{ complete: boolean, hits: object[] }}
 */
export function searchDocs(catalog, { query: text, alternatives = [], tab, type, limit = 10 }) {
  const phrasings = [text, ...alternatives].filter((phrase) => phrase.trim() !== "");
  const merged = mergeResults(phrasings.map((phrase) => rankOne(catalog, phrase)));
  const allowed = new Set(catalog.filter({ tab, type }).map((page) => page.index));
  const hits = [];
  for (const group of merged.pages) {
    if (hits.length >= limit) break;
    if (!allowed.has(group.page)) continue;
    const page = catalog.pages[group.page];
    const rows = catalog.sections(page);
    for (const hit of group.hits.slice(0, HITS_PER_PAGE)) {
      if (hits.length >= limit) break;
      const [heading, anchor, parent, lead] = rows[hit.doc - page.firstDoc] ?? [page.title, "", "", ""];
      const sitePath = anchor ? `${page.slug}.html#${anchor}` : `${page.slug}.html`;
      hits.push({
        title: heading,
        page: page.slug,
        page_title: page.title,
        breadcrumb: [page.tab, page.title, parent].filter(Boolean).join(" › "),
        path: sitePath,
        canonical: catalog.canonical(sitePath),
        lead,
        evidence: page.evidence,
        score: Math.round(hit.score * 100) / 100
      });
    }
  }
  return { complete: merged.complete, hits };
}
