/**
 * @module search/files
 *
 * The files search writes into the site (emit/search-index.mjs writes them): the engine
 * and the index files described in search/index.mjs, all under `search/`, plus
 * `search-index.json` at the site root: every section as { t: heading, p: breadcrumb,
 * u: URL from the site root, l: lead }, for external tooling. No page loads any of them
 * until a reader opens search (assets/js/40-search.js loads `search/engine.js`).
 */

import { engineScript } from "./engine.mjs";
import { shardName } from "./tokenize.mjs";

/** JSON that is also safe as a JavaScript expression (U+2028 and U+2029 escaped). */
export function scriptJson(value) {
  return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

const indexFile = (name, data) => `OmegaSearch.add(${JSON.stringify(name)},${scriptJson(data)});\n`;

/** Every section of the index as a flat list, for `search-index.json`. */
export function sectionList(index) {
  const entries = [];
  index.meta.pages.forEach(([title, path, crumb], page) => {
    for (const [heading, anchor, parent, lead] of index.pageDocs[page]) {
      const breadcrumb = [crumb, title, parent].filter(Boolean).join(" › ");
      entries.push({ t: heading, p: breadcrumb, u: anchor ? `${path}#${anchor}` : path, l: lead });
    }
  });
  return entries;
}

/** `[path, content]` for every file search writes, paths relative to the site root. */
export function searchFiles(index) {
  const files = [
    ["search/engine.js", engineScript()],
    ["search/meta.js", indexFile("meta", index.meta)]
  ];
  for (const [key, data] of index.shards) files.push([`search/${shardName(key)}.js`, indexFile(shardName(key), data)]);
  index.pageDocs.forEach((rows, page) => files.push([`search/d-${page}.js`, indexFile(`d-${page}`, rows)]));
  files.push(["search-index.json", scriptJson(sectionList(index))]);
  return files;
}
