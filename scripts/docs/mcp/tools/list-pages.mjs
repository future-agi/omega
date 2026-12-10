/**
 * @module docs-mcp/tools/list-pages
 *
 * `list_pages`: every page of the site in sidebar order, with its tab, type, evidence and
 * last-changed date (null where the build does not record one yet).
 */

import { EVIDENCE, PROVENANCE, S } from "../schema.mjs";
import { pageCanonical, ToolError } from "./_shared.mjs";

const PAGE = S.object(
  {
    path: S.string("The page path from the site root, without extension (pass it to get_page)."),
    title: S.string("The page title."),
    tab: S.string("The top-level tab (the first part of the breadcrumb)."),
    canonical: PROVENANCE.canonical,
    type: { type: ["string", "null"], description: "The page type, or null when the page declares none." },
    evidence: EVIDENCE,
    status: { type: ["string", "null"], description: "ready or stub, or null when the page declares none." },
    "last-changed": { type: ["string", "null"], description: "When the page last changed, or null when the build does not record it." }
  },
  ["path", "title", "tab", "canonical", "type", "evidence", "status", "last-changed"]
);

export const tool = {
  name: "list_pages",
  title: "List the Omega docs pages",
  description:
    "List every page of Omega's documentation in sidebar order, with its tab, page type, evidence class and canonical URL. " +
    "Filter by `tab` (for example \"Reference\") or `type` (for example \"how-to\"). Use it to browse; use search_docs to find a topic.",
  inputSchema: S.object({
    tab: S.string("Only pages in this top-level tab.", { maxLength: 100 }),
    type: S.string("Only pages of this page type.", { maxLength: 40 })
  }),
  outputSchema: S.object(
    {
      "doc-version": PROVENANCE["doc-version"],
      tabs: S.array(S.string("A tab."), "Every tab of the site, in sidebar order."),
      count: S.integer("Pages listed."),
      pages: S.array(PAGE, "The pages, in sidebar order.")
    },
    ["doc-version", "tabs", "count", "pages"]
  ),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, ctx) {
    const catalog = await ctx.catalog();
    const selected = catalog.filter({ tab: args.tab, type: args.type });
    if (selected.length === 0) {
      throw new ToolError(`No page matches${args.tab ? ` tab "${args.tab}"` : ""}${args.type ? ` type "${args.type}"` : ""}. Tabs: ${catalog.tabs().join(", ")}.`);
    }
    const pages = selected.map((page) => ({
      path: page.slug,
      title: page.title,
      tab: page.tab,
      canonical: pageCanonical(catalog, page),
      type: page.type,
      evidence: page.evidence,
      status: page.status,
      "last-changed": page.lastChanged
    }));
    const text = [
      `${pages.length} page(s) · doc-version ${catalog.docVersion.slice(0, 12)}`,
      ...catalog.tabs()
        .filter((tab) => pages.some((page) => page.tab === tab))
        .flatMap((tab) => [`\n## ${tab}`, ...pages.filter((page) => page.tab === tab).map((page) => `- ${page.path}: ${page.title}${page.type ? ` (${page.type})` : ""}${page.evidence ? ` [${page.evidence}]` : ""}`)])
    ].join("\n");
    return { structured: { "doc-version": catalog.docVersion, tabs: catalog.tabs(), count: pages.length, pages }, text };
  }
};
