/**
 * @module diagram
 *
 * Diagrams drawn at build time from fenced blocks. mermaid.mjs draws ```mermaid fences
 * (a documented subset of flowcharts and sequence diagrams) as inline SVG; a fence no
 * module claims renders as an ordinary code block.
 *
 * Every module in this directory (see lib/discover.mjs for which) exports a `diagram`:
 *
 *   export const diagram = {
 *     fences: ["mermaid"],            // fence languages it draws; two modules may not share one
 *     render(source, context) { ... } // HTML that replaces the code block
 *   };
 *
 * `context` is `{ language, info, provenance, options }`: the fence language, its whole
 * info string, the provenance markers stacked above the fence (see blocks/comment.mjs),
 * and renderMarkdown's options. A construct a renderer does not support should throw,
 * which fails the build. Put a renderer's parser, layout and SVG writer in `_`-prefixed
 * helpers so they are not registered themselves.
 */

import { assertUnique, discover } from "../lib/discover.mjs";

const entries = await discover(new URL(".", import.meta.url), "diagram");
for (const { file, value } of entries) {
  if (!Array.isArray(value.fences) || typeof value.render !== "function") {
    throw new Error(`${file}: diagram needs fences (an array) and render(source, context)`);
  }
}
assertUnique(entries, (diagram) => diagram.fences, "diagram fence");

const byFence = new Map(entries.flatMap(({ value }) => value.fences.map((fence) => [fence, value])));

/** The registered renderer for a fence language, or null for an ordinary code block. */
export function diagramFor(language) {
  return byFence.get(language) ?? null;
}
