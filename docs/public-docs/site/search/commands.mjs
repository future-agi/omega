/**
 * @module search/commands
 *
 * The command menu (docs v2 A4.11, SE-05) and the "Ask your coding agent" prompt (A4.11,
 * AR-16). With an empty query the search dialog lists commands instead of results:
 * a jump to each tab; Changelog, Known issues and Deprecations; "Copy llms.txt URL";
 * "Set up the docs MCP"; and "Report a docs problem", only in builds made with
 * `--repo-public`. search/extended.mjs builds the list from the sidebar and the pages
 * that exist, as rows [group, label, kind, value]:
 *
 *   go     value is a page path from the site root; the command opens it;
 *   copy   value is a path from the site root; the command copies its absolute URL;
 *   issue  value is a new-issue URL; the command opens it, with the current page's URL
 *          added to the issue body.
 *
 * Shared by Node (the tests) and the browser, under the rules of search/tokenize.mjs:
 * search/extended.mjs ships this file inside `search/extra.js`.
 */

/**
 * The commands as the dialog shows them: { group, label, href, copy, external }.
 * `resolve(path)` turns a path from the site root into the URL to open or copy, and
 * `pageUrl` is the page the reader is on.
 */
export function commandItems(commands, resolve, pageUrl) {
  return commands.map((row) => {
    const kind = row[2];
    const value = row[3];
    const item = { group: row[0], label: row[1], href: "", copy: "", external: false };
    if (kind === "copy") item.copy = resolve(value);
    else if (kind === "issue") {
      item.href = value + (value.indexOf("?") < 0 ? "?" : "&") + "body=" + encodeURIComponent("Page: " + pageUrl + "\n\n");
      item.external = true;
    } else item.href = resolve(value);
    return item;
  });
}

/**
 * The prompt "Ask your coding agent" copies when search finds nothing: the query, the
 * llms.txt URL, and how to set up the local docs MCP server (with the setup page's URL
 * when the site has one).
 */
export function askPrompt(query, llmsUrl, mcpUrl) {
  return (
    "Answer from the Omega docs (pre-release: prefer them to memory; cite page URLs): " + String(query).trim() +
    "\nDocs index: " + llmsUrl +
    "\nDocs for your checkout: node scripts/docs/mcp/server.mjs (local docs MCP" + (mcpUrl ? "; setup: " + mcpUrl : "") + ")"
  );
}
