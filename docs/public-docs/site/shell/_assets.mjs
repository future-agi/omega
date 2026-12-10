/**
 * @module shell/_assets
 *
 * The site's CSS and client JS, assembled from part files so each feature keeps its
 * own: `assets/css/*.css` and `assets/js/*.js` (next to this directory), read in
 * file-name order (hence the `NN-` prefixes), skipping names that start with `_`.
 *
 *   STYLES = "\n" + the CSS parts, separated by one blank line
 *   SCRIPT = "\n(function(){\n" + the JS parts, separated by one blank line + "})();\n"
 *
 * Every part ends with exactly one newline (trailing blank lines are trimmed). The JS
 * parts share ONE function scope: pick `var` names unique to your feature, or wrap
 * the part in its own block. Both are inlined into every page; the client JS budget
 * for the whole site is 12 KB (tests/budget.test.mjs).
 */

import { readdirSync, readFileSync } from "node:fs";

const ASSETS = new URL("../assets/", import.meta.url);
const byName = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/** The part files of `assets/<kind>/`, in the order they are concatenated. */
export function assetParts(kind) {
  const directory = new URL(`${kind}/`, ASSETS);
  return readdirSync(directory)
    .filter((name) => name.endsWith(`.${kind}`) && !name.startsWith("_"))
    .sort(byName)
    .map((name) => ({ name: `assets/${kind}/${name}`, text: readFileSync(new URL(name, directory), "utf8").replace(/\n*$/, "\n") }));
}

const join = (parts) => parts.map((part) => part.text).join("\n");

export const STYLES = `\n${join(assetParts("css"))}`;
export const SCRIPT = `\n(function(){\n${join(assetParts("js"))}})();\n`;
