/**
 * @module highlight
 *
 * Build-time syntax highlighting for fenced code, by language. Nothing runs in the
 * browser: the page ships classed `<span>`s and assets/css/61-code-tokens.css colours
 * them for the light and dark themes.
 *
 * Every module in this directory (see lib/discover.mjs for which) exports a `language`:
 *
 *   export const language = {
 *     names: ["js", "mjs", "ts"],   // fence languages it colours; two modules may not share one
 *     highlight(code) { ... }       // the code as HTML: escaped text, optionally in <span class>
 *   };
 *
 * The text content of what `highlight` returns must equal `code` byte for byte, so
 * copying a block still copies the source. `highlight()` below checks that on every
 * block and throws when a highlighter breaks it, so a lexer bug fails the build instead
 * of shipping a wrong snippet. A fence whose language no module claims (`text`, `go`,
 * `dockerfile`, …) is escaped as plain text.
 *
 * The highlighters: javascript (js, javascript, mjs, cjs, jsx), typescript (ts,
 * typescript, mts, cts, tsx), shell (bash, sh, shell, zsh), console (a `$ ` session),
 * json (json, jsonc, json5), python (python, py), yaml (yaml, yml) and diff (diff,
 * patch). They share highlight/_scan.mjs, which lists the token classes, and the
 * lexers in _js.mjs and _shell.mjs.
 *
 * The other `_` files here serve blocks/code.mjs, the code block itself: `_frame.mjs`
 * (title bar, chips, output blocks) and `_lines.mjs` (line numbers, highlighted lines,
 * annotations). They live here because blocks/ registers every file it holds.
 */

import { assertUnique, discover } from "../lib/discover.mjs";
import { escapeHtml, unescapeHtml } from "../lib/html.mjs";

const entries = await discover(new URL(".", import.meta.url), "language");
for (const { file, value } of entries) {
  if (!Array.isArray(value.names) || typeof value.highlight !== "function") {
    throw new Error(`${file}: language needs names (an array) and highlight(code)`);
  }
}
assertUnique(entries, (language) => language.names, "fence language");

const byName = new Map(entries.flatMap(({ value }) => value.names.map((name) => [name, value])));

/** The languages a highlighter is registered for. */
export const LANGUAGES = [...byName.keys()];

/** The text a browser shows (and copies) for highlighted HTML: tags dropped, entities decoded. */
export function textOf(html) {
  return unescapeHtml(html.replace(/<[^>]*>/g, ""));
}

/** `code` as HTML for a `<code>` element: highlighted when a module claims `language`, else escaped. */
export function highlight(code, language) {
  const registered = byName.get(language);
  if (!registered) return escapeHtml(code);
  const html = registered.highlight(code);
  if (textOf(html) !== code) {
    throw new Error(`the ${language} highlighter changed the text of a code block that starts ${JSON.stringify(code.slice(0, 60))}`);
  }
  return html;
}
