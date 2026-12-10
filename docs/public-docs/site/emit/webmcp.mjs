/**
 * @module emit/webmcp
 *
 * `webmcp.js`: the WebMCP tools (A4.5 [AR-19]) `search_docs` and `get_page`, for browsers
 * whose AI agent reads `navigator.modelContext` (or `document.modelContext`). Its source is
 * `assets/js/_webmcp.js`; the leading `_` keeps it out of the script every page inlines.
 *
 * No page loads it unless the browser has WebMCP: the inlined part assets/js/70-actions.js
 * checks for `registerTool` and only then adds a `<script src>` for this file. So a reader
 * without WebMCP downloads none of it, and the site's first-load JS grows by that check
 * alone. `search_docs` reuses the site's own search engine (search/engine.js), so an agent
 * ranks results exactly as the search dialog does.
 */

import { readFileSync } from "node:fs";

/** The lazily loaded chunk's source, and the path the site serves it at. */
export const WEBMCP_SOURCE = new URL("../assets/js/_webmcp.js", import.meta.url);
export const WEBMCP_OUTPUT = "webmcp.js";

export const emitter = {
  name: "webmcp",
  order: 42.5,
  async emit({ writeFile }) {
    await writeFile(WEBMCP_OUTPUT, readFileSync(WEBMCP_SOURCE, "utf8"));
  }
};
