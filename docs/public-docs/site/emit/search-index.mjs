/**
 * @module emit/search-index
 *
 * Writes site search (search/extended.mjs builds the index with the A4.11 additions,
 * search/files.mjs lists the files): `search/engine.js` and the index files under
 * `search/`, which no page loads until a reader opens search, plus `search-index.json`
 * for external tooling. The additions (facets, the command menu, synonyms, option rows)
 * are `search/extra.js` and `search/x-data.js`, loaded on the first open by a loader
 * appended to `search/engine.js`, and `api/search.json` (search/json-api.mjs). Part of
 * the search feature. Pages with `status=stub` are left out of the index.
 */

import { searchFiles } from "../search/files.mjs";
import { buildExtendedSearchIndex, withSearchAdditions } from "../search/extended.mjs";
import { agentContext } from "./_agent.mjs";

export const emitter = {
  name: "search-index",
  order: 40,
  async emit(site) {
    const { groups, config, result, writeFile } = site;
    // A stub (`status=stub`) is still being written: search does not offer it.
    const { stub } = agentContext(site);
    const index = buildExtendedSearchIndex({ sequence: site.sequence.filter((page) => !stub(page)), groups, config });
    for (const [path, content] of withSearchAdditions(searchFiles(index), index)) await writeFile(path, content);
    result.searchEntries = index.docCount;
  }
};
