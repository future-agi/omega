/**
 * @module search/facets
 *
 * Search facets (docs v2 A4.11, SE-04): chips for tab, page type, evidence and
 * applies-to, each with the number of result pages a click on it shows. Pure functions
 * over the facet data that search/extended.mjs writes into `search/x-data.js` and
 * `api/search.json`:
 *
 *   facets  [[name, [label, ...], [value, ...]], ...] for Tab, Type, Evidence and
 *           Applies to, in that order. A label is what a chip says ("How-to"), a value is
 *           what the page metadata says (`how-to`); the two lists are parallel.
 *   pages   one row per page, in the order of the index's pages (meta.pages):
 *           [tab, type, evidence, applies-to, applies-to, ...]. Each entry is an index
 *           into its facet's lists, or -1 when the page has no value; the tail holds
 *           every applies-to value the page has.
 *
 * `selected` is a list with one entry per facet: the chosen index, or -1 for any.
 *
 * Shared by Node (the JSON API's filters, the tests) and the browser: search/extended.mjs
 * ships this file inside `search/extra.js`, so it follows the rules of
 * search/tokenize.mjs (ES2018, no imports, top-level declarations only, comments on
 * their own lines).
 */

/** The indexes (into its labels) that one page has for one facet. */
export function facetValues(data, page, facet) {
  const row = data.pages[page] || [];
  if (facet < 3) return row[facet] >= 0 ? [row[facet]] : [];
  return row.slice(3);
}

/** Whether a page has every selected value. */
export function facetKeeps(data, page, selected) {
  for (let facet = 0; facet < data.facets.length; facet += 1) {
    const want = selected[facet];
    if (want >= 0 && facetValues(data, page, facet).indexOf(want) < 0) return false;
  }
  return true;
}

/**
 * For each facet, the values the result pages have and how many pages have each:
 * [[facet, [[value, count], ...]], ...], values in label order. `pages` are page
 * indexes. A facet's counts are taken over the pages the OTHER facets' selections keep,
 * so each count is the number of results a click on that chip shows.
 */
export function facetCounts(data, pages, selected) {
  const out = [];
  for (let facet = 0; facet < data.facets.length; facet += 1) {
    const others = selected.slice();
    others[facet] = -1;
    const counts = {};
    pages.forEach((page) => {
      if (!facetKeeps(data, page, others)) return;
      facetValues(data, page, facet).forEach((value) => {
        counts[value] = (counts[value] || 0) + 1;
      });
    });
    out.push([facet, Object.keys(counts).map((key) => [+key, counts[key]]).sort((a, b) => a[0] - b[0])]);
  }
  return out;
}
