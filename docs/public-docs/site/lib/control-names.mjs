/**
 * @module lib/control-names
 *
 * Names each code block's controls after the block, once a page is rendered (OME-994 r7, item 3).
 *
 * blocks/code.mjs writes every Copy button as "Copy code" and highlight/_frame.mjs every test link
 * as "View test source": a block does not know the page it sits on, so it cannot make its names
 * distinct. buildSite runs this over each rendered page:
 *
 *   View test source   aria-label "View test source <test>, for <block>, opens in a new tab"
 *   the block's name   `<span class="code-name" data-name="<block>" hidden>`, last in the title bar,
 *                      which assets/js/75-control-names.js turns into "Copy code: <block>" and
 *                      "Ask about this code: <block>" (the Copy button's markup stays the block's)
 *
 * `<block>` is the included file and its line range ("examples/x/index.mjs L10–L23"), else the
 * fence's title, else the language and the first line of the code ("sh, pnpm add @omega/sdk").
 * A name a page already used gets " (2)", " (3)", ... so no two controls on a page share one.
 */

import { escapeHtml, unescapeHtml } from "./html.mjs";

const text = (html) => unescapeHtml(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();

/** The first line of a block's code, cut to 48 characters. */
function firstLineOf(code) {
  const line = text(code.split("\n").find((candidate) => text(candidate) !== "") ?? "");
  return line.length > 48 ? `${line.slice(0, 47)}…` : line;
}

/** What a block is called, from its title bar and the code after it. */
function blockName(head, after) {
  const source = /<span class="code-source">Source: (?:<a [^>]*>|<span class="code-title"[^>]*>)(.*?)<\/(?:a|span)>/.exec(head);
  if (source) {
    const range = /<span class="code-range">(.*?)<\/span>/.exec(head);
    return `${text(source[1])}${range ? ` ${text(range[1])}` : ""}`;
  }
  const title = /<span class="code-title"[^>]*>(.*?)<\/span>/.exec(head);
  if (title) return text(title[1]);
  const code = /<code class="language-([^"]*)">([\s\S]*?)<\/code>/.exec(after);
  if (!code) return "code";
  const line = firstLineOf(code[2]);
  return line ? `${code[1]}, ${line}` : code[1];
}

/**
 * @param {string} html  a rendered page
 * @param {{ repoUrl?: string, repoRef?: string }} [repository]  where test links point, to name the test
 * @returns {string}
 */
export function nameControls(html, { repoUrl = "", repoRef = "" } = {}) {
  const used = new Map();
  const unique = (name) => {
    const count = (used.get(name) ?? 0) + 1;
    used.set(name, count);
    return count === 1 ? name : `${name} (${count})`;
  };
  const blob = `${repoUrl}/blob/${repoRef}/`;
  return html.replace(
    /<div class="code-head">((?:(?!<\/div>)[\s\S])*)<\/div>(<button class="copy" type="button" aria-label="Copy code">)?((?:(?!<\/pre>)[\s\S])*<\/pre>)?/g,
    (whole, head, copy, after = "") => {
      const block = blockName(head, after);
      const named = head.replace(/<a class="code-test-link" href="([^"]*)"([^>]*)>/, (link, href, rest) => {
        const url = unescapeHtml(href);
        let test = url.startsWith(blob) ? url.slice(blob.length) : url;
        try {
          test = decodeURIComponent(test);
        } catch {
          // a literal "%" in the path: name the test by its URL text
        }
        return `<a class="code-test-link" href="${href}"${rest} aria-label="${escapeHtml(unique(`View test source ${test}, for ${block}, opens in a new tab`))}">`;
      });
      // The Copy button's markup is the block's own (blocks/code.mjs); assets/js/75-control-names.js
      // names it, and the block's Ask button, from this hidden name.
      const name = copy ? `<span class="code-name" data-name="${escapeHtml(unique(block))}" hidden></span>` : "";
      return `<div class="code-head">${named}${name}</div>${copy ?? ""}${after}`;
    }
  );
}
