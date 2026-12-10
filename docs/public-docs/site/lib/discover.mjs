/**
 * @module lib/discover
 *
 * Directory auto-discovery: the extension mechanism of the site builder. A registry
 * directory (`blocks/`, `highlight/`, `diagram/`, `shell/`, `emit/`) has an `index.mjs`
 * that calls `discover` on its own directory, so a module dropped into the directory is
 * registered without editing a central list.
 *
 * Discovered: every `*.mjs` file directly in the directory, except
 *   - `index.mjs` (the registry itself),
 *   - `*.test.mjs` (tests),
 *   - names starting with `_` (helpers the modules share; they register nothing).
 *
 * Each discovered module must export the directory's contract object under one name
 * (`block`, `language`, `diagram`, `part`, `emitter`). A module that does not is an
 * error, not a silent skip, so a typo cannot drop a feature from the site.
 *
 * A discovered module must not import its own directory's `index.mjs`: the index is
 * still waiting on the module at that point, so the circular import never settles and
 * Node exits with code 13 ("Detected unsettled top-level await"). Take what the
 * registry hands you through the call's context instead.
 *
 * The same exit 13 happens on Node 18 and 22 (not on 24+) when a registry's discovery
 * runs while a module its entries import is still settling in the importer's own static
 * graph. So a file that statically imports markdown.mjs or links.mjs must not also
 * statically import a registry whose entries import them: build.mjs imports emit/
 * inside buildSite for this reason. CI runs Node 22, where this hangs.
 */

import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Code-unit order: the same on every platform and locale. */
const byName = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/** The module files `discover` imports from a directory, in file-name order. */
export function discoverableFiles(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs"))
    .map((entry) => entry.name)
    .filter((name) => name !== "index.mjs" && !name.startsWith("_") && !name.endsWith(".test.mjs"))
    .sort(byName);
}

/**
 * Import every discoverable module of `directory` and return its `exportName` export.
 *
 * @param {string | URL} directory  the registry directory (usually `new URL(".", import.meta.url)`)
 * @param {string} exportName  the contract export each module must provide
 * @param {{ ordered?: boolean }} [options]  `ordered`: each export needs a numeric `order`, and the
 *   result is sorted by it (ties keep file-name order)
 * @returns {Promise<Array<{ file: string, value: any }>>}  `file` is `<dir>/<name>.mjs`, for messages
 */
export async function discover(directory, exportName, { ordered = false } = {}) {
  const absolute = directory instanceof URL ? fileURLToPath(directory) : path.resolve(directory);
  const label = path.basename(absolute);
  const found = [];
  for (const name of discoverableFiles(absolute)) {
    const file = `${label}/${name}`;
    const module = await import(pathToFileURL(path.join(absolute, name)).href);
    const value = module[exportName];
    if (value === null || typeof value !== "object") {
      throw new Error(`${file} must export \`${exportName}\` (every module in ${label}/ is registered; name a helper _${name})`);
    }
    if (ordered && !Number.isFinite(value.order)) throw new Error(`${file}: \`${exportName}.order\` must be a number`);
    found.push({ file, value });
  }
  if (ordered) found.sort((left, right) => left.value.order - right.value.order);
  return found;
}

/** Fail when two discovered entries claim the same key (an order, a language, a fence). */
export function assertUnique(entries, keysOf, what) {
  const seen = new Map();
  for (const entry of entries) {
    for (const key of [keysOf(entry.value)].flat()) {
      if (seen.has(key)) throw new Error(`${seen.get(key)} and ${entry.file} both claim ${what} ${JSON.stringify(key)}`);
      seen.set(key, entry.file);
    }
  }
}
