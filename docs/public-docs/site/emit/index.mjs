/**
 * @module emit
 *
 * Everything the build writes, after every page has rendered and the link gate has
 * passed. Every module in this directory (see lib/discover.mjs for which) exports an
 * `emitter`:
 *
 *   export const emitter = {
 *     name: "sitemap",           // for messages
 *     order: 50,                 // emitters run one after another, lowest first; two may not share one
 *     async emit(site) { ... }   // write files through site.writeFile / site.copyFile
 *   };
 *
 * `site` holds:
 *   - out, repoRoot: the output directory (already emptied and created) and the repository root;
 *   - config: the resolved build options (baseUrl, repoUrl, repoRef, ...);
 *   - pages: every built page, rendered (slug, sourcePath, markdown, html, headings, title,
 *     description, sourceUrl); sequence: the pages in sidebar order (with navTitle);
 *     groups: the sidebar groups;
 *   - shell: the arguments every page render shares (groups, siteTitle, repoUrl, builtAt);
 *   - gate: the link gate (`gate.assets`: repository images the pages reference);
 *   - result: the build result; an emitter may record a count on it (searchEntries);
 *   - writeFile(path, content): write UTF-8 text at a `/`-separated path under out,
 *     creating directories; copyFile(from, path): copy a repo-relative file there.
 *
 * `.nojekyll` is written last (order 1000): it marks a directory as a finished
 * previous build, which is what lets the next build clear it (lib/output-dir.mjs).
 */

import { assertUnique, discover } from "../lib/discover.mjs";

const entries = await discover(new URL(".", import.meta.url), "emitter", { ordered: true });
for (const { file, value } of entries) {
  if (typeof value.emit !== "function") throw new Error(`${file}: emitter.emit must be a function`);
}
assertUnique(entries, (emitter) => emitter.order, "emitter order");
assertUnique(entries, (emitter) => emitter.name, "emitter name");

/** The emitters, in the order they run. */
export const EMITTERS = entries.map((entry) => entry.value);

/** Run every emitter against one build. */
export async function emitSite(site) {
  for (const emitter of EMITTERS) await emitter.emit(site);
}
