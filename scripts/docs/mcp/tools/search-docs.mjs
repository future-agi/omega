/**
 * @module docs-mcp/tools/search-docs
 *
 * `search_docs`: the site's own search, with the site's ranking (see ../search.mjs).
 */

import { EVIDENCE, PROVENANCE, S } from "../schema.mjs";
import { searchDocs } from "../search.mjs";
import { ToolError } from "./_shared.mjs";

const HIT = S.object(
  {
    title: S.string("The section heading."),
    page: S.string("The page path from the site root, without extension."),
    page_title: S.string("The page title."),
    breadcrumb: S.string("Tab › page › parent section."),
    path: S.string("The section's path from the site root, with its anchor."),
    canonical: PROVENANCE.canonical,
    lead: S.string("The first 140 characters of the section."),
    evidence: EVIDENCE,
    score: { type: "number", description: "The ranking score (higher ranks first)." }
  },
  ["title", "page", "page_title", "breadcrumb", "path", "canonical", "lead", "evidence", "score"]
);

export const tool = {
  name: "search_docs",
  title: "Search the Omega docs",
  description:
    "Search Omega's documentation, built from this checkout, with the same ranking as the docs site's search box. " +
    "Returns section hits (heading, breadcrumb, anchor URL, 140-character lead, evidence), best first. " +
    "Identifiers, env vars (OMEGA_*), CLI flags (--flag) and pasted error messages all work as queries; one typo is forgiven. " +
    "Pass up to 3 `alternatives` (rephrasings) to widen recall; results merge by best score. Cite the `canonical` of the hit you use.",
  inputSchema: S.object(
    {
      query: S.string("What to look for: words, an identifier, an env var, a flag or an error message.", { minLength: 1, maxLength: 500 }),
      alternatives: S.array(S.string("A rephrasing of the query.", { minLength: 1, maxLength: 500 }), "Up to 3 rephrasings, ranked separately and merged.", { maxItems: 3 }),
      tab: S.string("Only pages in this top-level tab (see list_pages for the tab names).", { maxLength: 100 }),
      type: S.string("Only pages of this page type (landing, concept, core-component, how-to, tutorial, recipe, integration, reference, troubleshooting, migration, meta).", { maxLength: 40 }),
      limit: S.integer("How many hits to return (default 10).", { minimum: 1, maximum: 20 })
    },
    ["query"]
  ),
  outputSchema: S.object(
    {
      query: S.string("The query."),
      alternatives: S.array(S.string("A rephrasing."), "The rephrasings that were merged."),
      complete: S.boolean("True when the hits match every word of a phrasing; false when they are the closest matches."),
      "doc-version": PROVENANCE["doc-version"],
      hits: S.array(HIT, "Section hits, best first.")
    },
    ["query", "alternatives", "complete", "doc-version", "hits"]
  ),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, ctx) {
    const catalog = await ctx.catalog();
    const alternatives = args.alternatives ?? [];
    // A model often fills the fields it has no value for with "": that means no filter, not a tab named "".
    const tab = args.tab?.trim() || undefined;
    const type = args.type?.trim() || undefined;
    const { complete, hits } = searchDocs(catalog, { query: args.query, alternatives, tab, type, limit: args.limit ?? 10 });
    if (hits.length === 0) {
      const tabs = tab !== undefined ? ` Tabs: ${catalog.tabs().join(", ")}.` : "";
      throw new ToolError(`No docs section matches "${args.query}".${tabs} Try fewer words, an identifier, or pass alternatives.`);
    }
    const lines = [
      `${hits.length} hit(s) for "${args.query}"${alternatives.length ? ` (+ ${alternatives.length} alternative phrasing(s))` : ""}${complete ? "" : " (closest matches: no section has every word)"} · doc-version ${catalog.docVersion.slice(0, 12)}`,
      "",
      ...hits.map((hit, index) => `${index + 1}. ${hit.breadcrumb} › ${hit.title}\n   ${hit.canonical}${hit.evidence ? ` [${hit.evidence}]` : ""}\n   ${hit.lead}`)
    ];
    return {
      structured: { query: args.query, alternatives, complete, "doc-version": catalog.docVersion, hits },
      text: lines.join("\n")
    };
  }
};
