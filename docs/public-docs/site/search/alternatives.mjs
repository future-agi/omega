/**
 * @module search/alternatives
 *
 * One search over several phrasings of a question (docs v2 A4-CR2, AR-29). An agent
 * that calls `search_docs` (the local docs MCP server, packet AX1) may add up to three
 * rephrasings: "checkpointer" with "save workflow state" and "resume a run". Each
 * phrasing is ranked by search/query.mjs exactly as the site ranks it, and the results
 * are merged:
 *
 *   - when at least one phrasing matches every one of its words, only the phrasings that
 *     do are merged, so a partial match never pushes out a complete one;
 *   - a section scores the best score any phrasing gave it, and a page its best section;
 *   - ties go to the earlier page in the sidebar, then the earlier section, as in rank().
 *
 * With no alternatives the result is rank()'s own, so the ranking-parity checks (site,
 * JSON API, MCP) compare the primary query alone.
 *
 * Pure and DOM-free, under the rules of search/tokenize.mjs, so the browser can bundle it
 * too (WebMCP's `search_docs`).
 */

import { rank } from "./query.mjs";

/** The most alternative phrasings one search takes; later ones are ignored. */
export const MAX_ALTERNATIVES = 3;

/** The phrasings a search runs: the query, then up to MAX_ALTERNATIVES distinct, non-empty others. */
export function phrasings(text, alternatives) {
  const list = [String(text)];
  const seen = {};
  seen[list[0].trim().toLowerCase()] = true;
  (alternatives || []).forEach((alternative) => {
    const key = String(alternative).trim().toLowerCase();
    if (key === "" || seen[key] === true || list.length > MAX_ALTERNATIVES) return;
    seen[key] = true;
    list.push(String(alternative));
  });
  return list;
}

/**
 * rank() over the query and its alternatives, merged by best score:
 * `{ words, complete, phrasings, pages: [{ page, score, hits: [{ doc, score }] }] }`.
 */
export function rankAll(view, text, alternatives) {
  const texts = phrasings(text, alternatives);
  const results = texts.map((phrasing) => rank(view, phrasing));
  if (results.length === 1) return Object.assign({ phrasings: texts }, results[0]);
  const complete = results.filter((result) => result.complete && result.pages.length > 0);
  const merged = complete.length > 0 ? complete : results;

  const words = [];
  const seenWords = {};
  const pages = new Map();
  merged.forEach((result) => {
    result.words.forEach((word) => {
      if (seenWords[word.term] === true) return;
      seenWords[word.term] = true;
      words.push(word);
    });
    result.pages.forEach((group) => {
      let page = pages.get(group.page);
      if (!page) pages.set(group.page, (page = { page: group.page, score: 0, docs: new Map() }));
      if (group.score > page.score) page.score = group.score;
      group.hits.forEach((hit) => {
        if (!(page.docs.get(hit.doc) >= hit.score)) page.docs.set(hit.doc, hit.score);
      });
    });
  });
  const ordered = Array.from(pages.values()).map((page) => ({
    page: page.page,
    score: page.score,
    hits: Array.from(page.docs, (entry) => ({ doc: entry[0], score: entry[1] })).sort((left, right) => right.score - left.score || left.doc - right.doc)
  }));
  ordered.sort((left, right) => right.score - left.score || left.page - right.page);
  return { words, complete: complete.length > 0, phrasings: texts, pages: ordered };
}
