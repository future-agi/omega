/**
 * @module docs-mcp/tools/_shared
 *
 * Helpers the tool modules share (the leading `_` keeps this file out of tool discovery).
 *
 * A tool module exports `tool`:
 *
 *   export const tool = {
 *     name: "search_docs",                        // the MCP tool name; unique
 *     title, description,                         // what a client and a model read
 *     inputSchema, outputSchema,                  // the schema subset of ../schema.mjs
 *     annotations: { readOnlyHint, ... },         // MCP tool annotations
 *     async run(args, ctx) { return { structured, text } }
 *   };
 *
 * `args` has already passed `inputSchema`. `ctx.catalog()` returns the site's catalog, or throws
 * the ToolError that names the build command when the site is missing or stale. A tool throws
 * ToolError for anything the calling model can fix (a wrong path, no match); the server turns it
 * into an `isError: true` result. `structured` must conform to `outputSchema`; `text` is what a
 * client without structured content shows the model, so it carries the citation line too.
 */

export { ToolError } from "../catalog.mjs";

/** The provenance every result carries (spec A4.8). */
export function provenance(catalog, canonical, evidence) {
  return evidence === undefined ? { "doc-version": catalog.docVersion, canonical } : { "doc-version": catalog.docVersion, canonical, evidence };
}

/** The line a text result starts with, so a model that only reads text can still cite. */
export function citeLine(catalog, canonical, evidence) {
  const parts = [`Canonical: ${canonical ?? "(none)"}`, `doc-version ${catalog.docVersion.slice(0, 12)}`];
  if (evidence) parts.push(`evidence ${evidence}`);
  return parts.join(" · ");
}

/** The canonical URL of a page, or of one of its sections. */
export function pageCanonical(catalog, page, anchor) {
  return catalog.canonical(anchor ? `${page.slug}.html#${anchor}` : `${page.slug}.html`);
}
