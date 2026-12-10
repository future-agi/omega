/**
 * @module docs-mcp/tools/get-symbol
 *
 * `get_symbol`: the reference section of one exported name, as Markdown.
 *
 * Where it looks, in order:
 *   1. `api/symbols.json`, when the build emits the static JSON API: the section at the entry's
 *      page and anchor, with its kind, import path and signature;
 *   2. a section whose heading is the name (`runAgent`, `` `runAgent(options)` ``), reference
 *      pages first, then the rest of the site in sidebar order;
 *   3. a table row on a reference page whose first cell is the name in code, returned with its
 *      section heading and the table's header.
 * Otherwise the tool says so and lists the closest search hits.
 */

import { readApi, sectionRange, twinHeadings } from "../catalog.mjs";
import { EVIDENCE, PROVENANCE, S } from "../schema.mjs";
import { searchDocs } from "../search.mjs";
import { citeLine, pageCanonical, provenance, ToolError } from "./_shared.mjs";

const MAX_SECTION_LINES = 400;

/** A heading reduced to the name it documents: backticks, a call signature and a trailing colon removed. */
export function headingName(heading) {
  return heading.replace(/`/g, "").replace(/\(.*\)\s*$/, "").replace(/[:\s]+$/, "").trim();
}

/** The symbol's entry in `api/symbols.json` (shape: docs/public-docs/site/emit/_shapes.mjs), or null. */
function apiEntry(dir, name) {
  const api = readApi(dir, "symbols.json");
  return (Array.isArray(api?.symbols) ? api.symbols : []).find((entry) => entry?.name === name) ?? null;
}

const isReference = (page) => page.slug.startsWith("reference/") || page.tab === "Reference";

async function sectionOf(catalog, page, anchor) {
  const lines = catalog.twin(page);
  const headings = await twinHeadings(lines);
  const at = headings.findIndex((heading) => heading.id === anchor);
  if (at < 0) return null;
  const { from, to } = sectionRange(headings, lines, at);
  return { markdown: lines.slice(from, Math.min(to, from + MAX_SECTION_LINES)).join("\n"), line: from + 1 };
}

async function tableRow(catalog, page, name) {
  const lines = catalog.twin(page);
  const cell = new RegExp(`^\\|\\s*\`${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\(.*?\\))?\`\\s*\\|`);
  const at = lines.findIndex((line) => cell.test(line));
  if (at < 0) return null;
  let top = at;
  while (top > 0 && lines[top - 1].startsWith("|")) top -= 1;
  const headings = (await twinHeadings(lines)).filter((heading) => heading.line < at);
  const heading = headings.at(-1);
  const header = lines.slice(top, Math.min(top + 2, at));
  const parts = [heading ? lines[heading.line] : `# ${page.title}`, "", ...header, lines[at]];
  return { markdown: parts.join("\n"), anchor: heading && heading.depth > 1 ? heading.id : null, line: at + 1 };
}

export const tool = {
  name: "get_symbol",
  title: "Look up an Omega API symbol",
  description:
    "Get the reference documentation of one exported Omega name (a function, class, type or constant such as runAgent, createOmega or McpServerNotAllowedError) as Markdown, with the canonical URL to cite. " +
    "For the fields of an options type, get_options gives the full generated table.",
  inputSchema: S.object({ name: S.string("The exported name, for example runAgent.", { minLength: 1, maxLength: 200 }) }, ["name"]),
  outputSchema: S.object(
    {
      name: S.string("The name looked up."),
      match: { type: "string", enum: ["api", "heading", "table-row"], description: "How it was found." },
      page: S.string("The page path from the site root, without extension."),
      title: S.string("The page title."),
      ...PROVENANCE,
      evidence: EVIDENCE,
      line: S.integer("Where the section starts in the page's twin (get_page's from_line)."),
      markdown: S.string("The section, as Markdown."),
      kind: { type: ["string", "null"], description: "function, class, type, const ..., when the JSON API records it." },
      import: { type: ["string", "null"], description: "The module to import it from, when the JSON API records it." },
      signature: { type: ["string", "null"], description: "Its signature, when the reference page shows one." },
      also_on: S.array(PROVENANCE.canonical, "Other sections whose heading is the same name.")
    },
    ["name", "match", "page", "title", "doc-version", "canonical", "evidence", "line", "markdown", "also_on"]
  ),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, ctx) {
    const catalog = await ctx.catalog();
    const name = args.name.trim().replace(/`/g, "").replace(/\(\)$/, "");
    const found = [];
    const api = apiEntry(catalog.dir, name);
    if (api?.page) {
      try {
        const { page } = catalog.resolve(api.page);
        const anchor = api.anchor || null;
        const section = anchor ? await sectionOf(catalog, page, anchor) : null;
        if (section) found.push({ match: "api", page, anchor, ...section });
      } catch {
        // an entry that points at no built page falls through to the headings
      }
    }
    const ordered = [...catalog.pages.filter(isReference), ...catalog.pages.filter((page) => !isReference(page))];
    for (const page of ordered) {
      for (const [heading, anchor] of catalog.sections(page)) {
        if (anchor && headingName(heading) === name) found.push({ match: "heading", page, anchor });
      }
    }
    if (found.length === 0) {
      for (const page of catalog.pages.filter(isReference)) {
        const row = await tableRow(catalog, page, name);
        if (row) {
          found.push({ match: "table-row", page, ...row });
          break;
        }
      }
    }
    if (found.length === 0) {
      const near = searchDocs(catalog, { query: name, limit: 5 }).hits.map((hit) => `${hit.breadcrumb} › ${hit.title} (${hit.canonical})`);
      throw new ToolError(`No reference section documents "${name}".${near.length ? ` Closest search hits:\n- ${near.join("\n- ")}` : ""}`);
    }
    const best = found[0];
    if (best.markdown === undefined) Object.assign(best, (await sectionOf(catalog, best.page, best.anchor)) ?? { markdown: `## ${name}`, line: 1 });
    const canonical = pageCanonical(catalog, best.page, best.anchor);
    const alsoOn = found.slice(1).map((entry) => pageCanonical(catalog, entry.page, entry.anchor)).filter((url) => url !== canonical);
    return {
      structured: {
        name,
        match: best.match,
        page: best.page.slug,
        title: best.page.title,
        ...provenance(catalog, canonical, best.page.evidence),
        line: best.line,
        markdown: best.markdown,
        kind: api?.kind ?? null,
        import: api?.import ?? null,
        signature: api?.signature ?? null,
        also_on: [...new Set(alsoOn)]
      },
      text: `${citeLine(catalog, canonical, best.page.evidence)}\n\n${best.markdown}${alsoOn.length ? `\n\nAlso documented at:\n- ${[...new Set(alsoOn)].join("\n- ")}` : ""}`
    };
  }
};
